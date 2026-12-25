import json, os, sys, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, '..', 'scripts'), HERE]
import build_lab_data as lab
import numpy as np
from fixture_parcels import FLOODS, PARCELS, bundle, rect
from flood_overlap import overlaps, shape_of


class KnownAnswers(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.names = list(PARCELS)
        cls.got = overlaps([shape_of(p[0]) for p in PARCELS.values()], [shape_of(r) for _, r in FLOODS])

    def row(self, name):
        i = self.names.index(name)
        return {k: float(v[i]) for k, v in self.got.items() if k != 'pairs'}

    def test_every_plot(self):
        for name, (_, share, covered, touching) in PARCELS.items():
            with self.subTest(name):
                r = self.row(name)
                self.assertAlmostEqual(r['covered'], covered, places=6)
                self.assertAlmostEqual(r['covered'] / r['area'], share, places=9)
                self.assertEqual(r['touching'], touching)

    def test_ground_under_two_zones_counts_once(self):
        self.assertAlmostEqual(self.row('TWICE')['summed'], 6000)
        self.assertAlmostEqual(self.row('TWICE')['covered'], 5000)
        self.assertAlmostEqual(self.row('STACKED')['summed'], 7500)
        self.assertAlmostEqual(self.row('STACKED')['covered'], 2500)

    def test_touching_is_not_overlapping(self):
        for name in ('EDGE', 'CORNER'):
            self.assertEqual(self.row(name)['covered'], 0)

    def test_fully_covered_is_exactly_all(self):
        r = self.row('FULL')
        self.assertEqual(r['covered'], r['area'])

    def test_outline_that_crosses_itself_is_repaired(self):
        bow = shape_of([[[0, 0], [10, 10], [10, 0], [0, 10], [0, 0]]])
        self.assertAlmostEqual(bow.area, 50)

    def test_nothing_to_draw(self):
        self.assertIsNone(shape_of([[[0, 0], [1, 1], [0, 0]]]))
        self.assertIsNone(shape_of(None))


class Files(unittest.TestCase):
    def test_numbers_survive_packing(self):
        v = [0, 1, -1, 63, 64, -64, -65, 8191, 8192, 2 ** 31, -2 ** 31, 10 ** 10]
        raw, out, i = lab.varints(v), [], 0
        while i < len(raw):
            z = s = 0
            while True:
                z |= (raw[i] & 127) << s
                s += 7
                i += 1
                if raw[i - 1] < 128:
                    break
            out.append(z >> 1 if z % 2 == 0 else -(z + 1 >> 1))
        self.assertEqual(out, v)

    def test_split_keeps_every_parcel_once(self):
        c = np.random.default_rng(1).random((5000, 2)) * 1000
        leaves = lab.split(c, (0, 0, 1000, 1000), 300)
        self.assertEqual(sorted(np.concatenate([i for i, _ in leaves]).tolist()), list(range(5000)))
        self.assertLessEqual(max(len(i) for i, _ in leaves), 300)

    def test_fixture_is_up_to_date(self):
        rows = list(bundle())
        lab.LEAF = 3
        version, *_ = lab.build([r for r in rows if r['t'] == 'parcel'], [r for r in rows if r['t'] == 'flood'], {}, '', 10, log=lambda *_: None)
        with open(os.path.join(HERE, 'fixtures', 'lab', 'versions.json')) as f:
            self.assertEqual(json.load(f)['current'], version, 'run python tests/fixture_parcels.py')


if __name__ == '__main__':
    unittest.main()
