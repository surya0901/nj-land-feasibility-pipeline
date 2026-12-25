"""A made-up village whose answers are known by hand. Every plot is a square of 100 by 100 feet unless it says otherwise.

None of this is real land. It is only used by the tests.
"""
import json, os

HERE = os.path.dirname(os.path.abspath(__file__))
X, Y = 400000.0, 500000.0


def rect(x, y, w, h, hole=False):
    """Outer rings clockwise, holes the other way, as in the source files."""
    r = [[X + x, Y + y], [X + x, Y + y + h], [X + x + w, Y + y + h], [X + x + w, Y + y], [X + x, Y + y]]
    return r[::-1] if hole else r


# name -> (rings, share of the parcel in a flood zone, square feet in a flood zone, flood polygons that share ground)
PARCELS = {
    'NONE': ([rect(0, 0, 100, 100)], 0, 0, 0),
    'FULL': ([rect(200, 0, 100, 100)], 1, 10000, 1),
    'HALF': ([rect(400, 0, 100, 100)], .5, 5000, 1),
    'EDGE': ([rect(600, 0, 100, 100)], 0, 0, 0),
    'CORNER': ([rect(800, 0, 100, 100)], 0, 0, 0),
    'TWICE': ([rect(0, 300, 100, 100)], .5, 5000, 2),                             # 30 and 30 feet wide, 10 in common
    'STACKED': ([rect(200, 300, 100, 100)], .25, 2500, 3),                         # the same zone drawn three times
    'DRY ISLAND': ([rect(400, 300, 100, 100)], .75, 7500, 1),                      # the zone has a hole of 50 by 50
    'COURTYARD': ([rect(600, 300, 100, 100), rect(625, 325, 50, 50, hole=True)], .5, 3750, 1),  # the parcel has one
    'TWO PARTS': ([rect(800, 300, 100, 100), rect(950, 300, 50, 100)], 1 / 3, 5000, 1),         # the small part is wet
}
FLOODS = [
    ('AE', [rect(150, -50, 200, 200)]),                                            # all of FULL
    ('AE', [rect(450, -50, 100, 200)]),                                            # the right half of HALF
    ('AE', [rect(700, 0, 50, 100)]),                                               # shares only an edge with EDGE
    ('A', [rect(900, 100, 50, 50)]),                                               # shares only a corner with CORNER
    ('AE', [rect(0, 300, 30, 100)]), ('AO', [rect(20, 300, 30, 100)]),
    ('AE', [rect(200, 300, 50, 50)]), ('AE', [rect(200, 300, 50, 50)]), ('VE', [rect(200, 300, 50, 50)]),
    ('AE', [rect(390, 290, 120, 120), rect(425, 325, 50, 50, hole=True)]),
    ('AE', [rect(600, 300, 50, 100)]),
    ('AH', [rect(940, 290, 70, 120)]),
]


def bundle():
    for name, (rings, *_) in PARCELS.items():
        yield {'t': 'parcel', 'a': {'PAMS_PIN': name, 'MUN_NAME': 'TESTVILLE BORO', 'COUNTY': 'NOWHERE', 'PROP_CLASS': '2', 'CALC_ACRE': .23}, 'g': rings}
    for zone, rings in FLOODS:
        yield {'t': 'flood', 'a': {'FLD_ZONE': zone, 'SFHA_TF': 'T'}, 'g': rings}


if __name__ == '__main__':
    import sys
    sys.path.insert(0, os.path.join(HERE, '..', 'scripts'))
    import build_lab_data as b
    b.LEAF = 3
    rows = list(bundle())
    made = b.build([r for r in rows if r['t'] == 'parcel'], [r for r in rows if r['t'] == 'flood'], {}, 'Test village, not real land', len(PARCELS), log=lambda *_: None)
    b.write(os.path.join(HERE, 'fixtures', 'lab'), *made, keep=False)
    with open(os.path.join(HERE, 'fixtures', 'lab', 'answers.json'), 'w') as f:
        json.dump({n: {'share': s, 'covered': c, 'touching': t} for n, (_, s, c, t) in PARCELS.items()}, f, indent=1)
