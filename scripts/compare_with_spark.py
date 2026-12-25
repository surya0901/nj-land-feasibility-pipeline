"""Compares the lab's flood overlap with the table the Spark job writes, parcel by parcel.

    python src/spatial_job.py --bundle data/parcels_flood_bundle.jsonl.gz --muni data/nj_municipalities.jsonl.gz --out out/parcel_features
    pip install pyarrow
    python scripts/compare_with_spark.py out/parcel_features

Spark's `flood_frac` adds up one flood polygon after the other and fills holes, the lab does neither. So the parcels
are sorted by whether one of those two things can happen to them. Where neither can, the numbers have to be the same.
"""
import json, os, sys

import numpy as np
import pyarrow.parquet as pq
import shapely
from shapely.geometry import MultiPolygon, Polygon

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_lab_data import ROOT, read_bundle
from flood_overlap import overlaps, shape_of


def as_spark_builds_it(rings):
    """build_poly() in src/spatial_job.py: every ring becomes ground, holes too."""
    p = [Polygon(r) for r in rings if len(r) >= 4]
    g = p[0] if len(p) == 1 else MultiPolygon(p).buffer(0)
    return g if g.is_valid else g.buffer(0)


def main(folder):
    t = pq.read_table(folder, columns=['pin', 'flood_frac']).to_pydict()
    spark_of = {p: f or 0 for p, f in zip(t['pin'], t['flood_frac'])}
    parcels, floods = read_bundle(f'{ROOT}/data/parcels_flood_bundle.jsonl.gz')
    if len(spark_of) != len(parcels):
        sys.exit(f'{folder} has {len(spark_of):,} parcels, the bundle {len(parcels):,}. Run the job without --fraction.')
    spark = np.array([spark_of[p['a']['PAMS_PIN']] for p in parcels])
    shapes, zones = [shape_of(p['g']) for p in parcels], [shape_of(f['g']) for f in floods]
    r = overlaps(shapes, zones)
    ours = r['covered'] / r['area']

    # which parcels can a filled hole reach?
    filled = np.array([as_spark_builds_it(f['g']) for f in floods], dtype=object)
    lost = [shapely.difference(a, b) for a, b in zip(filled, zones)]
    lost = np.array([d for d in lost if d.area > 0], dtype=object)
    near = np.array(shapes, dtype=object)
    who, hole = shapely.STRtree(lost).query(near, predicate='intersects')
    in_hole = np.bincount(who, shapely.area(shapely.intersection(near[who], lost[hole])), len(parcels)) > .01
    own_hole = np.array([abs(as_spark_builds_it(p['g']).area - a) > .01 for p, a in zip(parcels, r['area'])]) & (ours > 0)
    twice = r['summed'] - r['covered'] > .01
    clean = ~(in_hole | own_hole | twice)

    gap = np.abs(spark - ours)
    points = lambda mask: {'parcels': int(mask.sum()), 'off by more than 0.1 points': int((gap[mask] > .001).sum()),
                           '1 point': int((gap[mask] > .01).sum()), '10 points': int((gap[mask] > .1).sum()),
                           'largest gap in points': round(float(gap[mask].max() * 100), 7) if mask.any() else 0}
    out = {
        'parcels': len(parcels), 'flooded': {'spark': int((spark > 0).sum()), 'lab': int((ours > 0).sum())},
        'the methods cannot differ': points(clean),
        'and has some overlap': points(clean & (ours > 0)),
        'ground under two or more flood polygons': points(twice),
        'inside a hole of a flood polygon': points(in_hole),
        'the parcel itself has a hole': points(own_hole),
        'at least': {f'{t}%': {'spark': int((spark >= t / 100).sum()), 'lab': int((ours >= t / 100 - 1e-12).sum())} for t in (1, 10, 25, 50, 75, 90)},
    }
    print(json.dumps(out, indent=2))
    with open(f'{ROOT}/results/overlap_comparison.json', 'w') as f:
        json.dump(out, f, indent=2)


if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else f'{ROOT}/out/parcel_features')
