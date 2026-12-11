"""Batch spatial pipeline for NJ parcels (PySpark).
Stages: load -> clean/validate geometry -> municipality assignment (broadcast STR-tree)
-> flood overlay via grid-partitioned filter-and-refine join -> parcel feature table.
Coordinates are NJ State Plane (EPSG:3424, US feet)."""
import json, time, sys, argparse, math
from pyspark.sql import SparkSession, Row
from pyspark import StorageLevel

def build_poly(rings):
    from shapely.geometry import Polygon, MultiPolygon
    from shapely.validation import make_valid
    polys=[]
    for r in rings or []:
        if len(r) >= 4: polys.append(Polygon(r))
    if not polys: return None, 'empty'
    # ArcGIS rings: outer rings clockwise, holes counter-clockwise. Build via symmetric union for robustness.
    g = polys[0] if len(polys)==1 else MultiPolygon(polys).buffer(0)
    status='ok'
    if not g.is_valid:
        g = g.buffer(0); status='repaired'
        if not g.is_valid: g = make_valid(g); status='repaired'
    if g.is_empty: return None, 'empty'
    return g, status

NJ_BOUNDS=(190000, 0, 670000, 925000)  # generous EPSG:3424 bbox for New Jersey, feet

def parse_parcel(line):
    o=json.loads(line)
    if o.get('t')!='parcel': return []
    a=o['a']; g,st=build_poly(o['g'])
    if g is None: return [Row(pin=a.get('PAMS_PIN'), status='empty', wkb=None, area=0.0, px=None, py=None, mun_src=a.get('MUN_NAME'), county=a.get('COUNTY'), pclass=a.get('PROP_CLASS'))]
    minx,miny,maxx,maxy=g.bounds
    if not (NJ_BOUNDS[0]<=minx and maxx<=NJ_BOUNDS[2] and NJ_BOUNDS[1]<=miny and maxy<=NJ_BOUNDS[3]): st='out_of_bounds'
    p=g.representative_point()
    return [Row(pin=a.get('PAMS_PIN'), status=st, wkb=g.wkb, area=float(g.area), px=p.x, py=p.y, mun_src=a.get('MUN_NAME'), county=a.get('COUNTY'), pclass=a.get('PROP_CLASS'))]

def cells_for(bounds, size):
    minx,miny,maxx,maxy=bounds
    for i in range(int(math.floor(minx/size)), int(math.floor(maxx/size))+1):
        for j in range(int(math.floor(miny/size)), int(math.floor(maxy/size))+1):
            yield (i,j)

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument('--bundle', required=True); ap.add_argument('--muni', required=True)
    ap.add_argument('--fraction', type=float, default=1.0); ap.add_argument('--cores', type=int, default=4)
    ap.add_argument('--cell', type=float, default=5000.0); ap.add_argument('--out', default=None)
    ap.add_argument('--naive_check', action='store_true')
    args=ap.parse_args()
    spark=(SparkSession.builder.master(f'local[{args.cores}]').appName('nj-parcel-spatial')
           .config('spark.driver.memory','2g').config('spark.sql.shuffle.partitions', str(args.cores*4))
           .config('spark.ui.enabled','false').getOrCreate())
    sc=spark.sparkContext; sc.setLogLevel('ERROR')
    T={}; t0=time.time()
    raw=sc.textFile(args.bundle).repartition(args.cores*4)
    if args.fraction<1.0: raw=raw.sample(False, args.fraction, seed=42)
    parcels=raw.flatMap(parse_parcel).persist(StorageLevel.MEMORY_AND_DISK)
    n=parcels.count(); T['load_clean']=time.time()-t0
    stats=dict(parcels.map(lambda r:(r.status,1)).reduceByKey(lambda a,b:a+b).collect())

    # --- municipality assignment: broadcast STR-tree over 564 municipal polygons ---
    t1=time.time()
    munis=[]
    import gzip
    for line in gzip.open(args.muni,'rt'):
        attrs,rings=json.loads(line); g,_=build_poly(rings)
        if g is not None: munis.append((str(attrs.get('MUN_CODE')), attrs.get('MUN_LABEL'), g.wkb))
    bm=sc.broadcast(munis)
    def assign(it):
        from shapely import wkb as W
        from shapely.strtree import STRtree
        from shapely.geometry import Point
        geoms=[W.loads(m[2]) for m in bm.value]; tree=STRtree(geoms)
        for r in it:
            if r.px is None: yield (r.pin, None); continue
            pt=Point(r.px,r.py); hits=tree.query(pt, predicate='within')
            yield (r.pin, bm.value[hits[0]][0] if len(hits) else None)
    good=parcels.filter(lambda r: r.wkb is not None)
    mun=good.mapPartitions(assign)
    mun=mun.persist(StorageLevel.MEMORY_AND_DISK)
    mun_assigned=mun.filter(lambda x:x[1] is not None).count()
    mun_agree=mun.filter(lambda x:x[1] is not None and x[0] and str(x[0])[:4]==x[1]).count(); T['muni_join']=time.time()-t1

    # --- flood overlay: grid-partitioned filter-and-refine join ---
    t2=time.time(); size=args.cell
    flood=(sc.textFile(args.bundle).filter(lambda l: l.startswith('{"t":"flood"'))
           .map(lambda l: json.loads(l)).map(lambda o: build_poly(o['g'])[0]).filter(lambda g: g is not None)
           .flatMap(lambda g: [((c), g.wkb) for c in cells_for(g.bounds, size)]))
    pc=good.flatMap(lambda r: [((c),(r.pin, r.wkb, r.area)) for c in cells_for(__import__('shapely.wkb',fromlist=['loads']).loads(r.wkb).bounds, size)])
    cand=pc.join(flood)  # filter step 1: same grid cell
    def refine(kv):
        from shapely import wkb as W
        cell,((pin,pw,area),fw)=kv
        p=W.loads(pw); f=W.loads(fw)
        if not p.envelope.intersects(f.envelope): return []    # filter step 2: bounding boxes
        if not p.intersects(f): return []                        # refine: exact predicate
        inter=p.intersection(f)
        # avoid double counting pairs found in several cells: keep pair only in the cell holding the intersection's representative point
        rp=inter.representative_point(); c=(int(math.floor(rp.x/size)), int(math.floor(rp.y/size)))
        return [(pin, inter.area)] if c==cell else []
    ncand=cand.count()
    hits=cand.flatMap(refine).reduceByKey(lambda a,b:a+b)
    flood_parcels=hits.count(); T['flood_join']=time.time()-t2

    # --- feature table ---
    t3=time.time()
    feat=(good.map(lambda r:(r.pin,(r.area,r.pclass,r.county))).leftOuterJoin(mun).leftOuterJoin(hits)
          .map(lambda kv: Row(pin=kv[0], area_sqft=kv[1][0][0][0], prop_class=kv[1][0][0][1], county=kv[1][0][0][2], municipality=kv[1][0][1], flood_frac=min(1.0,(kv[1][1] or 0.0)/kv[1][0][0][0]) if kv[1][0][0][0] else 0.0)))
    df=spark.createDataFrame(feat)
    if args.out: df.write.mode('overwrite').parquet(args.out)
    else: df.count()
    T['features_write']=time.time()-t3
    T['total']=time.time()-t0
    res=dict(fraction=args.fraction, cores=args.cores, cell=size, parcels=n, status=stats, muni_assigned=mun_assigned, muni_agree_with_pin=mun_agree, candidate_pairs=ncand, flood_parcels=flood_parcels, times=T)
    if args.naive_check:
        nf=flood.map(lambda x:x[1]).distinct().count(); res['naive_pairs']=good.count()*nf
    print('RESULT '+json.dumps(res)); spark.stop()

if __name__=='__main__': main()
