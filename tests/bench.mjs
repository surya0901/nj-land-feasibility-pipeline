/**
 * How long do questions take? Writes results/lab_bench.json.
 *
 *     node tests/bench.mjs
 *
 * "first" starts with nothing loaded and includes reading, unzipping and unpacking the pieces it needs from the local
 * disk (no network). "again" is the median of 200 runs with those pieces in memory. "no index" puts the same test to
 * every one of the parcels, which is what the index saves.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus, platform, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Boundary, countAtLeast, IN, Lab, OUT, sharesGround } from '../docs/explore/engine.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..'), data = join(root, 'docs', 'explore', 'data');
const version = JSON.parse(readFileSync(join(data, 'versions.json'))).current;
const manifest = JSON.parse(readFileSync(join(data, version, 'manifest.json')));
let bytes = 0;
const open = () => new Lab(manifest, async (name) => {
  const z = readFileSync(join(data, version, name)), b = gunzipSync(z);
  bytes += z.length;
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
}).open();
const areas = Object.fromEntries(JSON.parse(readFileSync(join(root, 'docs/explore/areas.json'))).map((a) => [a.id, a.feet]));
const round = (x, y, r, n = 48) => Array.from({ length: n }, (_, i) => [x + r * Math.cos((i / n) * 2 * Math.PI), y + r * Math.sin((i / n) * 2 * Math.PI)]);
const questions = {
  'a few blocks in South River': round(526300, 589000, 700),
  'the South River preset': areas['south-river'],
  'the Dunellen and Middlesex preset': areas.dunellen,
  'a circle six miles wide around New Brunswick': round(508800, 603400, 15840),
  'both counties': areas.all,
};
const median = (v) => v.sort((a, b) => a - b)[v.length >> 1];
const ms = (v) => +v.toFixed(v < 10 ? 2 : 0);

const warm = await open();
for (let i = 0; i < manifest.leaves.length; i++) await warm.leaf(i);
const rows = [];
for (const [name, feet] of Object.entries(questions)) {
  const b = new Boundary(feet.map(([x, y]) => [(x - manifest.origin[0]) * 10, (y - manifest.origin[1]) * 10]));
  const cold = await open();
  bytes = 0;
  let t = performance.now();
  const r = await cold.query(b);
  const first = performance.now() - t, got = bytes, again = [];
  for (let i = 0; i < 200; i++) again.push((t = performance.now(), await warm.query(b), performance.now() - t));
  const plain = [];
  let parcels = 0;
  for (let i = 0; i < 5; i++) {
    t = performance.now();
    parcels = 0;
    for (const p of warm.leaves.values()) {
      const leaf = await p, { box } = leaf;
      for (let k = 0; k < leaf.count; k++) {
        const w = b.sort(box[k * 4], box[k * 4 + 1], box[k * 4 + 2], box[k * 4 + 3]);
        if (w === IN || (w !== OUT && sharesGround(leaf, k, b))) parcels++;
      }
    }
    plain.push(performance.now() - t);
  }
  if (parcels !== r.parcels) throw new Error(`${name}: the index finds ${r.parcels} parcels, a plain scan ${parcels}`);
  t = performance.now();
  let sum = 0;
  for (let i = 0; i < 1e5; i++) sum += countAtLeast(r.shares, (i % 100) / 100);
  rows.push({
    question: name, corners: b.count, 'square miles': +(b.area / 5280 ** 2).toFixed(2), parcels: r.parcels, 'at 25% or more': countAtLeast(r.shares, 0.25),
    'pieces opened': `${r.work.opened} of ${r.work.leaves}`, 'taken whole': r.work.whole, 'KB read': Math.round(got / 1024),
    'boxes compared': r.work.boxes, 'exact tests': r.work.exact,
    'first, ms': ms(first), 'again, ms': ms(median(again)), 'no index, ms': ms(median(plain)), 'new threshold, microseconds': +((performance.now() - t) / 100).toFixed(2) + (sum < 0),
  });
}
const out = {
  dataset: { version, parcels: manifest.parcels, floodPolygons: manifest.floodPolygons, corners: manifest.corners, pieces: manifest.leaves.length },
  environment: { node: process.version, cpu: cpus()[0].model, cores: cpus().length, memoryGB: Math.round(totalmem() / 2 ** 30), os: platform() }, rows,
};
console.log(out.dataset, out.environment);
console.table(rows);
writeFileSync(join(root, 'results', 'lab_bench.json'), JSON.stringify(out, null, 2) + '\n');
