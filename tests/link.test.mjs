import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Boundary } from '../docs/explore/engine.js';
import { degrees, lonLat } from '../docs/explore/grid.js';
import { LinkError, readLink, readLoop, writeLink, writeLoop } from '../docs/explore/link.js';
import { tidy } from '../docs/explore/loop.js';

const areas = JSON.parse(readFileSync(new URL('../docs/explore/areas.json', import.meta.url)));

test('a boundary comes out of a link exactly as it went in', () => {
  for (const a of areas) {
    const points = a.feet.map(([x, y]) => [x * 10, y * 10]);
    assert.deepEqual(readLoop(writeLoop(points)), points, a.name);
  }
  const odd = [[-5, 0], [2 ** 31, -7], [3, 2 ** 33]];
  assert.deepEqual(readLoop(writeLoop(odd)), odd);
});

test('the whole question comes back', () => {
  const q = { version: 'b1bc25b3', least: 40, points: [[1, 2], [300, 4], [5, 600]], pin: '1223_305_4' };
  assert.deepEqual(readLink(writeLink(q)), q);
  assert.equal(readLink(writeLink({ ...q, pin: undefined })).pin, null);
  assert.equal(readLink(''), null);
});

test('a link that was damaged is refused, never half understood', () => {
  const good = writeLink({ version: 'b1bc25b3', least: 40, points: [[1000, 2000], [30000, 4000], [5000, 60000]] });
  const refused = (hash, what) => assert.throws(() => readLink(hash), (e) => e instanceof LinkError && e.message === what, hash);
  for (let i = 1; i < good.length - good.indexOf('&b=') - 3; i++) refused(good.slice(0, -i), 'boundary');
  refused(good.replace('t=40', 't=0'), 'threshold');
  refused(good.replace('t=40', 't=4.5'), 'threshold');
  refused(good.replace('v=b1bc25b3', 'v=latest'), 'version');
  // one wrong letter
  const at = good.indexOf('&b=') + 5;
  refused(good.slice(0, at) + (good[at] === 'A' ? 'B' : 'A') + good.slice(at + 1), 'boundary');
});

test('the presets are boundaries the engine accepts', () => {
  for (const a of areas) assert.ok(new Boundary(a.feet.map(([x, y]) => [x * 10, y * 10])).area > 1e6, a.name);
});

test('a loop drawn by hand is thinned out and loses its loose ends', () => {
  const px = 100, hand = [];
  for (let i = 0; i <= 400; i++) {
    const a = (i / 400) * 2 * Math.PI * 1.04, shake = Math.sin(i * 1.7) * 0.4 * px;
    hand.push([20000 * Math.cos(a) + shake, 15000 * Math.sin(a) - shake + (i > 385 ? (i - 385) * 90 : 0)]);
  }
  const loop = tidy(hand, px);
  assert.ok(loop.length < 60 && loop.length > 8, String(loop.length));
  const b = new Boundary(loop);
  assert.ok(Math.abs(b.area / ((Math.PI * 20000 * 15000) / 100) - 1) < 0.02, 'and keeps its size');
});

test('ticks on the edge of the map agree with PROJ', () => {
  // pyproj 3.7, EPSG:3424 to EPSG:4326
  for (const [x, y, lon, lat] of [[525520, 588492, -74.37999997332687, 40.44899904119936], [411166, 510830, -74.78999843839938, 40.23549977775266], [600000, 700000, -74.11059862458993, 40.75450311553238]]) {
    const [a, b] = lonLat(x, y);
    assert.ok(Math.abs(a - lon) < 1e-8 && Math.abs(b - lat) < 1e-8);
  }
  assert.equal(degrees(-74.5055556, 1 / 360), `74°30'20"`);
  assert.equal(degrees(40.5, 1 / 60), `40°30'`);
});
