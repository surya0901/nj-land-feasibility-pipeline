"""Prepares the data behind "Explore the map" (docs/explore/).

    pip install shapely numpy
    python scripts/build_lab_data.py                      # both counties, about a minute
    python scripts/build_lab_data.py --towns "TRENTON CITY,HAMILTON TWP" --label "Trenton and Hamilton only"

Reads the same bundle as the Spark job and writes one folder, named after a hash of its own content:

    docs/explore/data/versions.json                 which versions are here and which one is current
    docs/explore/data/<version>/manifest.json       coverage, method, sources, the pieces and their bounds, town lines
    docs/explore/data/<version>/flooded.bin.gz      every parcel with any overlap: numbers, plus a light outline
    docs/explore/data/<version>/leaf/000.bin.gz     about 1,450 parcels each: exact outlines and their attributes

The pieces ("leaves") come from a k-d split: the map is halved by parcel count, again and again, along its longer
side. A leaf's bounds tell the browser whether it can take all of it, none of it, or has to look inside.

Outlines in the leaves keep every corner at the 0.1 foot precision of the source. Only the light outlines in
flooded.bin.gz and the flood shapes are simplified or cut for drawing. No number is computed from those.
"""
import argparse, gzip, hashlib, json, os, sys, time

import numpy as np
import shapely
from shapely.geometry import box, shape

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from flood_overlap import METHOD, overlaps, shape_of

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UNIT = 10                 # steps per foot. The source has one decimal, so nothing is lost
LEAF = 1500               # split until a leaf holds no more parcels than this
LIGHT, WIDE = 20, 50      # in the overview, corners of parcels sit on a 2 foot grid and those of flood zones on 5 feet
ZONES = ['A', 'AE', 'AH', 'AO', 'VE']
SOURCES = {
    'parcels': 'NJ Office of GIS, Parcels and MOD-IV Composite of NJ, Mercer and Middlesex counties',
    'flood': 'FEMA National Flood Hazard Layer, special flood hazard areas (SFHA_TF = T)',
    'towns': 'NJ Office of GIS, Municipal Boundaries of NJ',
    'crs': 'EPSG:3424, New Jersey State Plane, US survey feet',
}


def varints(values):
    """Signed integers, small ones in one byte: zigzag, then 7 bits at a time."""
    v = np.asarray(values, dtype=np.int64)
    z = ((v << 1) ^ (v >> 63)).astype(np.uint64)
    out = np.zeros((len(z), 6), dtype=np.uint8)
    used = np.zeros((len(z), 6), dtype=bool)
    for i in range(6):
        more = z >> np.uint64(7) > 0
        live = used[:, i - 1] & (out[:, i - 1] >= 128) if i else np.ones(len(z), bool)
        used[:, i] = live
        out[:, i] = np.where(live, (z & np.uint64(127)).astype(np.uint8) | (more.astype(np.uint8) << 7), 0)
        z = np.where(live, z >> np.uint64(7), z)
    assert not (out[used[:, 5], 5] >= 128).any(), 'number too large'
    return out[used].tobytes()


def pack(head, *columns):
    """One file: length of the header, the header as JSON, then columns of varints with their lengths in it."""
    blobs = [varints(c) for c in columns]
    head = json.dumps({**head, 'columns': [[len(c), len(b)] for c, b in zip(columns, blobs)]},
                      separators=(',', ':'), ensure_ascii=False).encode()
    return len(head).to_bytes(4, 'little') + head + b''.join(blobs)


def ring_columns(shapes):
    """Lists of rings (integer corners, first one not repeated) -> rings per shape, corners per ring, differences."""
    rings, corners, flat = [], [], []
    for rs in shapes:
        rings.append(len(rs))
        for r in rs:
            corners.append(len(r))
            flat.append(r)
    xy = np.concatenate(flat) if flat else np.zeros((0, 2), np.int64)
    d = np.diff(xy, axis=0, prepend=np.zeros((1, 2), np.int64)) if len(xy) else xy
    return rings, corners, d[:, 0], d[:, 1]


def open_ring(coords, origin, step=1):
    r = np.rint((np.asarray(coords, dtype=np.float64)[:, :2] - origin) * UNIT / step).astype(np.int64)
    keep = np.any(r != np.roll(r, 1, axis=0), axis=1)
    return r[keep]


def rings_of(geom, origin, step=1):
    out = []
    for p in shapely.get_parts(geom):
        if p.geom_type != 'Polygon' or p.is_empty:
            continue
        for ring in (p.exterior, *p.interiors):
            r = open_ring(ring.coords, origin, step)
            if len(r) >= 3:
                out.append(r)
    return out


def without_specks(p, least):
    """A flood shape for drawing: slivers between merged neighbours are left out."""
    if p.geom_type != 'Polygon' or p.area < 1:
        return shapely.Polygon()
    return shapely.Polygon(p.exterior, [h for h in p.interiors if shapely.Polygon(h).area >= least])


def hilbert(x, y, bits=16):
    """Distance along a Hilbert curve, so that neighbours in the file are neighbours on the ground."""
    x, y = x.astype(np.int64).copy(), y.astype(np.int64).copy()
    d = np.zeros(len(x), np.int64)
    s = 1 << (bits - 1)
    while s:
        rx, ry = (x & s) > 0, (y & s) > 0
        d += s * s * ((3 * rx) ^ ry)
        flip = ~ry & rx
        x[flip], y[flip] = (1 << bits) - 1 - x[flip], (1 << bits) - 1 - y[flip]
        swap = ~ry
        x[swap], y[swap] = y[swap], x[swap].copy()
        s >>= 1
    return d


def split(centres, cell, limit):
    """k-d split -> [(indices, cell)]"""
    todo, done = [(np.arange(len(centres)), cell)], []
    while todo:
        ids, (x0, y0, x1, y1) = todo.pop()
        if len(ids) <= limit:
            done.append((ids, (x0, y0, x1, y1)))
            continue
        c = centres[ids]
        axis = int(np.ptp(c[:, 1]) > np.ptp(c[:, 0]))
        cut = float(np.median(c[:, axis]))
        low = c[:, axis] < cut
        if not low.any() or low.all():        # a stack of parcels on one spot
            done.append((ids, (x0, y0, x1, y1)))
            continue
        a, b = ((x0, y0, cut, y1), (cut, y0, x1, y1)) if axis == 0 else ((x0, y0, x1, cut), (x0, cut, x1, y1))
        todo += [(ids[low], a), (ids[~low], b)]
    # west to east, south to north, so the numbering means something to a person
    return sorted(done, key=lambda d: hilbert(*[np.array([int((d[1][k] + d[1][k + 2]) / 2 - cell[k]) >> 3]) for k in (0, 1)])[0])


def read_bundle(path):
    parcels, floods = [], []
    with gzip.open(path, 'rt') if path.endswith('.gz') else open(path) as f:
        for line in f:
            o = json.loads(line)
            (parcels if o['t'] == 'parcel' else floods).append(o)
    return parcels, floods


def build(parcels, floods, towns, label, of, log=print):
    """-> (version, {file name: bytes}, manifest)"""
    t = time.time()
    shapes = [shape_of(p['g']) for p in parcels]
    good = [i for i, s in enumerate(shapes) if s is not None and s.area > 0]
    if len(good) < len(parcels):
        log(f'left out {len(parcels) - len(good)} parcels without an area')
    parcels, shapes = [parcels[i] for i in good], [shapes[i] for i in good]
    flood_shapes, flood_rows = [], []
    for f in floods:
        s = shape_of(f['g'])
        if s is not None:
            flood_shapes.append(s)
            flood_rows.append(f['a'])
    log(f'{len(parcels):,} parcels, {len(flood_shapes):,} flood polygons as shapes, {time.time() - t:.0f} s')
    r = overlaps(shapes, flood_shapes)
    wet = np.flatnonzero(r['covered'] > 0)
    log(f'{len(wet):,} parcels with ground in a flood zone, {time.time() - t:.0f} s')
    zone_bits = np.zeros(len(parcels), np.int64)
    bit = {z: 1 << i for i, z in enumerate(ZONES)}
    np.bitwise_or.at(zone_bits, r['pairs'][:, 0], np.array([bit[flood_rows[z]['FLD_ZONE']] for z in r['pairs'][:, 1]], np.int64) if len(r['pairs']) else np.zeros(0, np.int64))

    b = shapely.bounds(np.array(shapes, dtype=object))
    fb = shapely.bounds(np.array(flood_shapes, dtype=object)) if flood_shapes else b[:0]
    everything = np.vstack([b, fb])
    origin = np.floor(everything[:, :2].min(0))
    size = np.ceil(everything[:, 2:].max(0) - origin)
    centres = np.column_stack([(b[:, 0] + b[:, 2]) / 2, (b[:, 1] + b[:, 3]) / 2])
    leaves = split(centres, (*origin, *(origin + size)), LEAF)

    names = sorted({(p['a']['MUN_NAME'], p['a']['COUNTY']) for p in parcels})
    town_no = {n: i for i, n in enumerate(names)}
    # neighbouring flood polygons become one, so that no line is drawn between them
    merged = shapely.union_all(np.array(flood_shapes, dtype=object)) if flood_shapes else shapely.Polygon()
    blob = np.array(shapely.get_parts(merged), dtype=object)
    blob_tree = shapely.STRtree(blob)
    log(f'{len(leaves)} leaves, flood layer merged into {len(blob):,} shapes, {time.time() - t:.0f} s')

    files, leaf_rows, wet_rows, light = {}, [], [], []
    for no, (ids, cell) in enumerate(leaves):
        x0, y0 = cell[0], cell[1]
        q = np.clip((centres[ids] - (x0, y0)) / max(cell[2] - x0, cell[3] - y0, 1) * 65535, 0, 65535)
        ids = ids[np.argsort(hilbert(q[:, 0], q[:, 1]), kind='stable')]
        at = origin + np.floor((np.array([x0, y0]) - origin))
        rings, fixes = [], {}
        for k, i in enumerate(ids):
            rs = [open_ring(g, at) for g in parcels[i]['g'] if len(g) >= 4]
            rs = [q for q in rs if len(q) >= 3]
            rings.append(rs)
            # the browser gets the area from the corners. Where a source outline crosses itself that is not enough
            plain = abs(sum(float(np.sum(q[:, 0] * np.roll(q[:, 1], -1) - np.roll(q[:, 0], -1) * q[:, 1])) for q in rs)) / 2 / UNIT ** 2
            if abs(plain - r['area'][i]) > .05:
                fixes[k] = round(float(r['area'][i]), 2)
        window = box(*cell)
        near = [shapely.intersection(blob[j], window) for j in blob_tree.query(window, predicate='intersects')]
        flood_rings = [q for g in near for p in shapely.get_parts(g) if (q := rings_of(without_specks(p, 100), at))]
        a = [parcels[i]['a'] for i in ids]
        origin_here = [int(v) for v in np.rint((at - origin) * UNIT)]
        files[f'leaf/{no:03d}.bin.gz'] = pack(
            {'origin': origin_here,
             'pin': [q['PAMS_PIN'] for q in a], 'town': [town_no[q['MUN_NAME'], q['COUNTY']] for q in a],
             'use': [q.get('PROP_CLASS') or '' for q in a], 'acres': [q.get('CALC_ACRE') or 0 for q in a], 'area': fixes},
            *ring_columns(rings), *ring_columns(flood_rings))
        low = np.floor((b[ids, :2].min(0) - origin) * UNIT).astype(int)
        high = np.ceil((b[ids, 2:].max(0) - origin) * UNIT).astype(int)
        cellq = [round((cell[k] - origin[k % 2]) * UNIT) for k in range(4)]
        leaf_rows.append({'n': len(ids), 'corners': sum(len(q) for s in rings for q in s), 'box': [*map(int, low), *map(int, high)], 'cell': cellq})
        for k, i in enumerate(ids):
            if r['covered'][i] > 0:
                wet_rows.append((no, k, i))
                light.append(rings_of(shapely.simplify(shapes[i], 8), origin, LIGHT))

    w = np.array([i for *_, i in wet_rows], int)
    cents = lambda v: np.rint(v * 100).astype(np.int64)
    # fully covered stays exactly fully covered after rounding
    area, covered = cents(r['area'][w]), cents(r['covered'][w])
    leaf_col = np.array([q[0] for q in wet_rows] or [0])[:len(w)]
    wide = shapely.simplify(merged, 40)
    flood_light = [q for p in shapely.get_parts(wide) if p.area > 20000 and (q := rings_of(without_specks(p, 20000), origin, WIDE))]
    files['flooded.bin.gz'] = pack(
        {'pin': [parcels[i]['a']['PAMS_PIN'] for i in w], 'steps': [LIGHT, WIDE]},
        np.diff(leaf_col, prepend=0) if len(w) else [], [q[1] for q in wet_rows], area, covered,
        cents(r['summed'][w]) - covered, r['touching'][w], zone_bits[w],
        [town_no[parcels[i]['a']['MUN_NAME'], parcels[i]['a']['COUNTY']] for i in w],
        *ring_columns(light), *ring_columns(flood_light))
    log(f'packed, {time.time() - t:.0f} s')

    hulls = town_lines(names, towns, origin)
    raw = hashlib.sha256(METHOD.encode())
    for name in sorted(files):
        raw.update(name.encode() + hashlib.sha256(files[name]).digest())
    version = raw.hexdigest()[:8]
    counts = np.bincount([town_no[p['a']['MUN_NAME'], p['a']['COUNTY']] for p in parcels], minlength=len(names))
    manifest = {
        'version': version, 'label': label, 'parcels': len(parcels), 'of': of, 'flooded': len(w),
        'floodPolygons': len(flood_shapes), 'corners': sum(q['corners'] for q in leaf_rows),
        'method': METHOD, 'sources': SOURCES, 'unit': 1 / UNIT, 'zones': ZONES,
        'origin': [float(v) for v in origin], 'size': [int(v * UNIT) for v in size],
        'towns': [{'name': towns[n]['name'] if n in towns else n[0].title(), 'county': n[1].title(), 'parcels': int(k),
                   **hulls.get(n, {})} for n, k in zip(names, counts)],
        'leaves': leaf_rows,
    }
    return version, files, manifest


def town_lines(names, towns, origin):
    """Simplified town outlines and a place for each name. For drawing only."""
    out = {}
    for n in names:
        o = towns.get(n)
        if not o:
            continue
        s = o['shape']
        p = max(shapely.get_parts(s), key=lambda q: q.area)
        spot = shapely.maximum_inscribed_circle(p, tolerance=200)
        x, y = spot.coords[0]
        out[n] = {'at': [round((x - origin[0]) * UNIT), round((y - origin[1]) * UNIT)], 'room': round(spot.length * UNIT),
                  'rings': [q.ravel().tolist() for q in rings_of(shapely.simplify(s, 40), origin)]}
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--bundle', default=f'{ROOT}/data/parcels_flood_bundle.jsonl.gz')
    ap.add_argument('--muni', default=f'{ROOT}/data/nj_municipalities.jsonl.gz')
    ap.add_argument('--out', default=f'{ROOT}/docs/explore/data')
    ap.add_argument('--towns', help='only these towns, separated by commas, spelled as in the bundle')
    ap.add_argument('--label', help='what this data covers, shown on the map')
    ap.add_argument('--keep', action='store_true', help='keep older versions, so that links made with them still open')
    a = ap.parse_args()
    parcels, floods = read_bundle(a.bundle)
    total = len(parcels)
    if a.towns:
        want = {s.strip().lower() for s in a.towns.split(',')}
        parcels = [p for p in parcels if p['a']['MUN_NAME'].lower() in want]
        if not parcels:
            sys.exit('No parcel is in those towns.')
        if not a.label:
            names = sorted({p['a']['MUN_NAME'] for p in parcels})
            a.label = 'Only ' + ', '.join(names[:-1]).title() + (' and ' if names[1:] else '') + names[-1].title()
    label = a.label or 'All of ' + ' and '.join(sorted({p['a']['COUNTY'].title() for p in parcels})) + ' counties'
    version, files, manifest = build(parcels, floods, read_muni(a.muni), label, total)
    write(a.out, version, files, manifest, a.keep)


def read_muni(path):
    """Town outlines keyed like the parcels: (name, county)."""
    out = {}
    if not os.path.exists(path):
        return out
    with gzip.open(path, 'rt') if path.endswith('.gz') else open(path) as f:
        for line in f:
            about, rings = json.loads(line)
            s = shape_of(rings)
            if s is not None:
                out[(about['MUN'], about['COUNTY'])] = {'name': about['NAME'], 'shape': s}
    return out


def write(out, version, files, manifest, keep):
    known = os.path.join(out, 'versions.json')
    old = json.load(open(known))['versions'] if os.path.exists(known) else []
    if not keep:
        import shutil
        for v in old:
            if v != version:
                shutil.rmtree(os.path.join(out, v), ignore_errors=True)
        old = []
    base = os.path.join(out, version)
    os.makedirs(os.path.join(base, 'leaf'), exist_ok=True)
    total = 0
    for name, data in files.items():
        z = gzip.compress(data, 9, mtime=0)
        total += len(z)
        with open(os.path.join(base, name), 'wb') as f:
            f.write(z)
    with open(os.path.join(base, 'manifest.json'), 'w') as f:
        json.dump(manifest, f, separators=(',', ':'))
    with open(known, 'w') as f:
        json.dump({'current': version, 'versions': [version] + [v for v in old if v != version]}, f)
    print(f'version {version}: {manifest["label"]}, {manifest["parcels"]:,} of {manifest["of"]:,} parcels, '
          f'{len(manifest["leaves"])} leaves, {total / 1e6:.1f} MB')


if __name__ == '__main__':
    main()
