import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Boundary, countAtLeast, IN, Lab, OUT, sharesGround } from '../docs/explore/engine.js';

const here = dirname(fileURLToPath(import.meta.url));
export async function openLab(folder, version) {
  version ??= JSON.parse(readFileSync(join(folder, 'versions.json'))).current;
  const read = async (name) => {
    const b = gunzipSync(readFileSync(join(folder, version, name)));
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
  };
  return new Lab(JSON.parse(readFileSync(join(folder, version, 'manifest.json'))), read).open();
}

const village = await openLab(join(here, 'fixtures', 'lab'));
const answers = JSON.parse(readFileSync(join(here, 'fixtures', 'lab', 'answers.json')));
const [ox, oy] = village.manifest.origin;
/** Feet in the village -> whole numbers */
const at = (x, y) => [Math.round((400000 + x - ox) * 10), Math.round((500000 + y - oy) * 10)];
const loop = (...p) => new Boundary(p.map(([x, y]) => at(x, y)));
const box = (x, y, w, h) => loop([x, y], [x + w, y], [x + w, y + h], [x, y + h]);
const names = async (lab, boundary) => {
  const out = [];
  for (let no = 0; no < lab.manifest.leaves.length; no++) {
    const leaf = await lab.leaf(no);
    for (let i = 0; i < leaf.count; i++) {
      const [x0, y0, x1, y1] = leaf.box.subarray(i * 4, i * 4 + 4), where = boundary.sort(x0, y0, x1, y1);
      if (where === IN || (where !== OUT && sharesGround(leaf, i, boundary))) out.push(leaf.pin[i]);
    }
  }
  return out.sort();
};
const found = async (b) => {
  const list = await names(village, b), q = await village.query(b);
  assert.equal(q.parcels, list.length, 'the index and a plain scan agree');
  return list;
};

test('the flood numbers of the village arrive as they are known', async () => {
  for (const [pin, a] of Object.entries(answers)) {
    const spot = await village.find(pin, [0, 0, 1e6, 1e6]);
    const p = await village.parcel(spot.leaf, spot.row);
    assert.equal(p.pin, pin);
    assert.ok(Math.abs(p.share - a.share) < 1e-9, `${pin}: ${p.share}`);
    assert.equal(p.covered, a.covered);
    assert.equal(p.touching, a.touching);
  }
});

test('ground under two flood polygons is reported as counted once', async () => {
  const spot = await village.find('TWICE');
  const p = await village.parcel(spot.leaf, spot.row);
  assert.equal(p.twice, 1000);
  assert.deepEqual(p.zones, ['AE', 'AO']);
});

test('a boundary takes every parcel it shares ground with', async () => {
  assert.deepEqual(await found(box(-10, -10, 120, 120)), ['NONE']);
  assert.deepEqual(await found(box(50, 50, 200, 10)), ['FULL', 'NONE']);
  assert.deepEqual(await found(box(-50, -50, 1200, 600)), Object.keys(answers).sort());
});

test('touching an edge or a corner is not sharing ground', async () => {
  assert.deepEqual(await found(box(100, 0, 100, 100)), [], 'the gap between two plots');
  assert.deepEqual(await found(box(100, 100, 80, 80)), [], 'corner to corner');
  assert.deepEqual(await found(box(100, 0, 100.1, 100)), ['FULL'], 'one tenth of a foot further');
});

test('a boundary drawn exactly along a parcel takes that parcel', async () => {
  assert.deepEqual(await found(box(0, 0, 100, 100)), ['NONE']);
  assert.deepEqual(await found(loop([0, 0], [50, 0], [100, 0], [100, 100], [0, 100])), ['NONE'], 'with an extra corner');
  assert.deepEqual(await found(loop([0, 0], [0, 100], [100, 100], [100, 0])), ['NONE'], 'the other way round');
});

test('a boundary inside a parcel, across its corners, or in its hole', async () => {
  assert.deepEqual(await found(box(20, 20, 40, 40)), ['NONE']);
  assert.deepEqual(await found(loop([0, 0], [100, 100], [0, 200])), ['NONE'], 'the line only passes through corners');
  assert.deepEqual(await found(loop([0, 0], [100, 0], [100, -50])), [], 'on the far side of the same edge');
  assert.deepEqual(await found(box(630, 330, 40, 40)), [], 'the courtyard belongs to nobody');
  assert.deepEqual(await found(box(625, 325, 50, 50)), [], 'exactly the courtyard');
  assert.deepEqual(await found(box(630, 330, 50, 40)), ['COURTYARD']);
  assert.deepEqual(await found(box(905, 310, 40, 40)), [], 'between the two parts');
  assert.deepEqual(await found(box(955, 310, 40, 40)), ['TWO PARTS']);
});

test('boundaries that make no sense are refused, with the reason', () => {
  const refused = (code, ...p) => assert.throws(() => loop(...p), (e) => e.code === code, code);
  refused('corners', [0, 0], [10, 10]);
  refused('corners', [0, 0], [0, 0], [10, 10]);
  refused('crosses', [0, 0], [100, 100], [100, 0], [0, 100]);
  refused('crosses', [0, 0], [200, 0], [100, 0], [100, 100]);
  refused('crosses', [0, 0], [100, 0], [200, 0]);
  refused('small', [0, 0], [10, 0], [10, 10], [0, 10]);
  assert.throws(() => loop([0, 0], [100, 100], [100, 0], [0, 100]), (e) => Math.hypot(e.at[0] - at(50, 50)[0], e.at[1] - at(50, 50)[1]) < 1);
});

test('the threshold counts parcels at or above it', async () => {
  const q = await village.query(box(-50, -50, 1200, 600));
  assert.equal(q.shares.length, 7);
  const want = { 1: 7, 25: 7, 26: 6, 33: 6, 34: 5, 50: 5, 51: 2, 75: 2, 76: 1, 100: 1 };
  for (const [t, n] of Object.entries(want)) assert.equal(countAtLeast(q.shares, t / 100), n, `${t}%`);
});

test('the parcel under a point', async () => {
  const pins = async (x, y) => Promise.all((await village.at(...at(x, y))).map(async (p) => (await village.leaf(p.leaf)).pin[p.row]));
  assert.deepEqual(await pins(50, 50), ['NONE']);
  assert.deepEqual(await pins(650, 350), []);
  assert.deepEqual(await pins(610, 350), ['COURTYARD']);
  assert.deepEqual(await pins(975, 350), ['TWO PARTS']);
});

const truth = JSON.parse(readFileSync(join(here, 'fixtures', 'queries.json')));
const folder = join(here, '..', 'docs', 'explore', 'data');
const here2 = existsSync(join(folder, truth.version));
test(`${truth.queries.length} questions about the real map, answered the same by GEOS ${truth.geos}`, { skip: !here2 && 'another dataset version is built' }, async (t) => {
  const lab = await openLab(folder, truth.version);
  for (const q of truth.queries) {
    const b = new Boundary(q.points), r = await lab.query(b);
    assert.equal(r.parcels, q.parcels, q.kind);
    for (const [least, n] of Object.entries(q.atLeast)) assert.equal(countAtLeast(r.shares, least / 100), n, `${q.kind}, ${least}%`);
  }
  // for the smaller ones also the names, not only how many
  for (const q of truth.queries.filter((x) => x.parcels < 3000)) {
    const pins = await names(lab, new Boundary(q.points));
    assert.equal(createHash('sha1').update(pins.sort().join('\n')).digest('hex'), q.pins, q.kind);
  }
});
