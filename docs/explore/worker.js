// Everything slow happens here, off the thread that draws: fetching, unzipping, cutting shapes into triangles, asking.
import earcut from '../earcut.js';
import { Boundary, Lab } from './engine.js';

let lab = null;
let latest = 0;

const missing = (what) => Object.assign(new Error(`${what} did not load.`), { code: 'network' });

async function get(url) {
  let reply;
  try {
    reply = await fetch(url);
  } catch {
    throw missing(url);
  }
  if (!reply.ok) throw missing(url);
  return reply;
}

const unzip = async (reply) => new Response(reply.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();

/** Triangles, and optionally edges, for shapes. Positions are in feet from (ox, oy). */
function mesh(shapes, ox, oy, { edges = false, rows = true, polygons = false } = {}) {
  const { count, firstRing, firstCorner, xs, ys } = shapes;
  const at = new Float32Array(xs.length * 2), row = rows ? new Uint16Array(xs.length) : null;
  for (let i = 0; i < xs.length; i++) {
    at[i * 2] = (xs[i] - ox) / 10;
    at[i * 2 + 1] = (ys[i] - oy) / 10;
  }
  const cut = [], firstCut = new Uint32Array(count + 1);
  for (let s = 0; s < count; s++) {
    const a = firstRing[s], b = firstRing[s + 1];
    if (row) row.fill(s, firstCorner[a], firstCorner[b]);
    // flood shapes are stored as one outer ring with its holes. A parcel can have several parts
    const groups = b - a === 1 ? [[a]] : polygons ? [[...Array(b - a).keys()].map((k) => a + k)] : partsOf(shapes, a, b);
    for (const rings of groups) {
      const flat = [], from = [], holes = [];
      for (const r of rings) {
        if (r !== rings[0]) holes.push(flat.length / 2);
        for (let c = firstCorner[r]; c < firstCorner[r + 1]; c++) {
          flat.push(at[c * 2], at[c * 2 + 1]);
          from.push(c);
        }
      }
      for (const t of earcut(flat, holes.length ? holes : undefined)) cut.push(from[t]);
    }
    firstCut[s + 1] = cut.length;
  }
  const out = { at, row, cut: Uint32Array.from(cut), firstCut };
  if (edges) {
    const line = new Uint32Array(xs.length * 2);
    let n = 0;
    for (let r = 0; r < firstCorner.length - 1; r++)
      for (let c = firstCorner[r], p = firstCorner[r + 1] - 1; c < firstCorner[r + 1]; p = c++) {
        line[n++] = p;
        line[n++] = c;
      }
    out.line = line;
  }
  return out;
}

/** Rings of one parcel -> [[outer, hole, hole], [outer], ...] by which ring lies in which. */
function partsOf({ firstCorner, xs, ys }, a, b) {
  const holds = (r, x, y) => {
    let odd = false;
    for (let i = firstCorner[r], j = firstCorner[r + 1] - 1; i < firstCorner[r + 1]; j = i++)
      if (ys[i] > y !== ys[j] > y && x < ((xs[j] - xs[i]) * (y - ys[i])) / (ys[j] - ys[i]) + xs[i]) odd = !odd;
    return odd;
  };
  const parts = new Map(), inside = [];
  for (let r = a; r < b; r++) {
    const c = firstCorner[r], x = (xs[c] + xs[c + 1]) / 2, y = (ys[c] + ys[c + 1]) / 2;
    const around = [];
    for (let q = a; q < b; q++) if (q !== r && holds(q, x, y)) around.push(q);
    inside.push(around);
    if (around.length % 2 === 0) parts.set(r, [r]);
  }
  for (let r = a; r < b; r++) {
    const around = inside[r - a];
    if (around.length % 2) around.find((q) => inside[q - a].length === around.length - 1 && parts.get(q)?.push(r));
  }
  return [...parts.values()];
}

const buffersOf = (o) => Object.values(o).flatMap((v) => (ArrayBuffer.isView(v) ? [v.buffer] : v && v.constructor === Object ? buffersOf(v) : []));

const jobs = {
  async open({ version }) {
    const known = await (await get('data/versions.json')).json();
    version ??= known.current;
    if (!known.versions.includes(version)) return { gone: true, known };
    const base = `data/${version}/`;
    const manifest = await (await get(`${base}manifest.json`)).json();
    lab = await new Lab(manifest, async (name) => unzip(await get(base + name))).open();
    const f = lab.flooded;
    const table = { pin: f.pin, leaf: f.leaf, row: f.row, share: f.share, covered: f.covered, town: f.town, firstOfLeaf: f.firstOfLeaf };
    return { known, manifest, table, parcels: mesh(f.outline, 0, 0), flood: mesh(f.flood, 0, 0, { rows: false, polygons: true }) };
  },

  async query({ points }, tell) {
    const mine = ++latest;
    const r = await lab.query(new Boundary(points), { onLoad: (ready, of) => mine === latest && tell({ ready, of }), alive: () => mine === latest });
    return r && { ...r, shares: r.shares };
  },

  async mesh({ leaf: no }) {
    const leaf = await lab.leaf(no), [ox, oy] = leaf.origin, f = lab.flooded;
    const share = new Float32Array(leaf.count);
    for (let i = f.firstOfLeaf[no]; i < f.firstOfLeaf[no + 1]; i++) share[f.row[i]] = f.share[i];
    return { origin: leaf.origin, share, parcels: mesh(leaf.parcels, ox, oy, { edges: true }), flood: mesh(leaf.flood, ox, oy, { rows: false, polygons: true }) };
  },

  async at({ x, y }) {
    const all = await lab.at(x, y);
    return all.length ? { ...(await jobs.parcel(all[0])), stacked: all.length - 1 } : null;
  },

  async parcel({ leaf, row }) {
    const p = await lab.parcel(leaf, row);
    const [x0, y0, x1, y1] = p.box, wide = Math.max(x1 - x0, y1 - y0, 300);
    // the drawing in the inspector is wider than it is high
    return { ...p, ...(await lab.around([x0 - wide * 2, y0 - wide * 0.8, x1 + wide * 2, y1 + wide * 0.8])) };
  },

  async find({ pin, near }) {
    const spot = await lab.find(pin, near);
    return spot && jobs.parcel(spot);
  },
};

onmessage = async ({ data: { id, job, ...rest } }) => {
  try {
    const out = await jobs[job](rest, (progress) => postMessage({ id, progress }));
    // only what was made for this answer may be handed over. The table and the leaves stay here
    postMessage({ id, out }, job === 'mesh' ? buffersOf(out) : []);
  } catch (e) {
    postMessage({ id, error: { code: e.code ?? 'broken', at: e.at, message: e.message } });
  }
};
