"""Answers a set of boundary questions with GEOS, for the tests to compare the browser engine with.

    python scripts/check_queries.py        # writes tests/fixtures/queries.json, about a minute
    node --test tests/

The two share no code. GEOS decides on every parcel whether its interior meets the interior of the boundary
(DE-9IM pattern T********), on the same whole numbers the browser uses.
"""
import hashlib, json, math, os, sys

import numpy as np
import shapely
from shapely.geometry import Polygon

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_lab_data import ROOT, UNIT, read_bundle
from flood_overlap import overlaps, shape_of

DATA = f'{ROOT}/docs/explore/data'


def boundaries(origin, size, shapes, rng):
    """Round-ish loops from a garden to a county, and boundaries that run exactly along parcel lines."""
    out = []
    centres = shapely.get_coordinates(shapely.centroid(shapes))
    for radius in (60, 150, 400, 1000, 2500, 6000, 15000, 40000):
        for _ in range(5):
            x, y = centres[rng.integers(len(centres))]
            n = int(rng.integers(3, 60))
            turn = np.sort(rng.random(n)) * 2 * math.pi
            if n < 6:
                turn = np.arange(n) / n * 2 * math.pi + rng.random()
            r = radius * UNIT * (0.55 + 0.45 * rng.random(n))
            out.append((f'loop of {radius} ft', np.column_stack([x + r * np.cos(turn), y + r * np.sin(turn)])))
    simple = [i for i in rng.permutation(len(shapes))[:400] if shapes[i].geom_type == 'Polygon' and not shapes[i].interiors]
    for i in simple[:20]:
        out.append(('exactly one parcel', shapely.get_coordinates(shapes[i])[:-1]))
    x0, y0, x1, y1 = -100, -100, size[0] + 100, size[1] + 100
    out.append(('both counties', np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]])))
    return [(k, np.rint(p).astype(int)) for k, p in out]


def main():
    version = json.load(open(f'{DATA}/versions.json'))['current']
    m = json.load(open(f'{DATA}/{version}/manifest.json'))
    origin = np.array(m['origin'])
    parcels, floods = read_bundle(f'{ROOT}/data/parcels_flood_bundle.jsonl.gz')
    true = [shape_of(p['g']) for p in parcels]
    r = overlaps(true, [shape_of(f['g']) for f in floods])
    share = np.rint(r['covered'] * 100) / np.rint(r['area'] * 100)
    whole = [shape_of([np.rint((np.array(g) - origin) * UNIT) for g in p['g']]) for p in parcels]
    whole = np.array([w if w is not None else Polygon() for w in whole], dtype=object)
    pins = np.array([p['a']['PAMS_PIN'] for p in parcels])
    tree = shapely.STRtree(whole)
    rows = []
    for kind, p in boundaries(origin, m['size'], whole, np.random.default_rng(7)):
        b = Polygon(p)
        if not b.is_valid or b.area < 1000 * UNIT ** 2:
            continue
        near = tree.query(b)
        hit = near[shapely.relate_pattern(whole[near], b, 'T********')]
        rows.append({'kind': kind, 'points': p.tolist(), 'parcels': int(len(hit)),
                     'atLeast': {str(t): int((share[hit] >= t / 100).sum()) for t in (1, 10, 25, 50, 75, 100)},
                     'pins': hashlib.sha1('\n'.join(sorted(pins[hit])).encode()).hexdigest()})
        print(kind, len(hit), rows[-1]['atLeast'], flush=True)
    with open(f'{ROOT}/tests/fixtures/queries.json', 'w') as f:
        json.dump({'version': version, 'geos': shapely.geos_version_string, 'queries': rows}, f, separators=(',', ':'))


if __name__ == '__main__':
    main()
