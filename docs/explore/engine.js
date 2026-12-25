/**
 * The part that answers the question: which parcels share ground with this boundary, and how much of each is in a
 * flood zone? It has no page and no drawing in it, so the same file runs in the worker and in the tests.
 *
 * All positions are whole numbers, tenths of a foot from the corner of the data. A product of two of them stays far
 * below 2^53, so every "which side of this line is that corner on" is answered exactly, never nearly.
 */

export const UNITS_PER_FOOT = 10;

/* ---------- reading the files ---------- */

/** One file: length of the header, the header, then columns of numbers in 1 to 6 bytes each. */
export function unpack(buffer) {
  const bytes = new Uint8Array(buffer);
  const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + size)));
  let at = 4 + size;
  const columns = head.columns.map(([count, length]) => {
    const out = new Float64Array(count);
    const end = at + length;
    for (let i = 0; i < count; i++) {
      let byte = bytes[at++], z = byte & 127, scale = 128;
      while (byte > 127) {
        byte = bytes[at++];
        z += (byte & 127) * scale;
        scale *= 128;
      }
      out[i] = z % 2 ? -(z + 1) / 2 : z / 2;
    }
    if (at !== end) throw new Error('The file is damaged.');
    return out;
  });
  return { head, columns };
}

/** Rings per shape, corners per ring and differences between corners, back into plain positions. */
function shapesFrom(ringCount, cornerCount, dx, dy, step = 1, ox = 0, oy = 0) {
  const firstRing = new Uint32Array(ringCount.length + 1);
  for (let i = 0; i < ringCount.length; i++) firstRing[i + 1] = firstRing[i] + ringCount[i];
  const firstCorner = new Uint32Array(cornerCount.length + 1);
  for (let i = 0; i < cornerCount.length; i++) firstCorner[i + 1] = firstCorner[i] + cornerCount[i];
  const xs = new Int32Array(dx.length), ys = new Int32Array(dy.length);
  let x = 0, y = 0;
  for (let i = 0; i < dx.length; i++) {
    x += dx[i];
    y += dy[i];
    xs[i] = x * step + ox;
    ys[i] = y * step + oy;
  }
  return { count: ringCount.length, firstRing, firstCorner, xs, ys };
}

export function boxesOf(shapes) {
  const box = new Int32Array(shapes.count * 4);
  for (let i = 0; i < shapes.count; i++) {
    let x0 = 2 ** 31 - 1, y0 = x0, x1 = -x0, y1 = -x0;
    const from = shapes.firstCorner[shapes.firstRing[i]], to = shapes.firstCorner[shapes.firstRing[i + 1]];
    for (let c = from; c < to; c++) {
      const x = shapes.xs[c], y = shapes.ys[c];
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    box.set([x0, y0, x1, y1], i * 4);
  }
  return box;
}

/**
 * Boxes around boxes. The parcels of a leaf are stored in the order of a Hilbert curve, so 16 in a row are neighbours
 * already and nothing has to be sorted.
 */
const FAN = 16;
export function treeOver(box) {
  const levels = [box];
  while (levels[levels.length - 1].length > FAN * 4) {
    const below = levels[levels.length - 1], n = below.length / 4;
    const level = new Int32Array(Math.ceil(n / FAN) * 4);
    for (let i = 0; i < n; i += FAN) {
      let x0 = 2 ** 31 - 1, y0 = x0, x1 = -x0, y1 = -x0;
      for (let k = i; k < Math.min(n, i + FAN); k++) {
        x0 = Math.min(x0, below[k * 4]);
        y0 = Math.min(y0, below[k * 4 + 1]);
        x1 = Math.max(x1, below[k * 4 + 2]);
        y1 = Math.max(y1, below[k * 4 + 3]);
      }
      level.set([x0, y0, x1, y1], (i / FAN) * 4);
    }
    levels.push(level);
  }
  return levels;
}

export function readLeaf(buffer) {
  const { head, columns: c } = unpack(buffer);
  const [ox, oy] = head.origin;
  const parcels = shapesFrom(c[0], c[1], c[2], c[3], 1, ox, oy);
  const flood = shapesFrom(c[4], c[5], c[6], c[7], 1, ox, oy);
  const box = boxesOf(parcels);
  return { ...head, count: parcels.count, parcels, flood, box, tree: treeOver(box) };
}

/** Every parcel with any ground in a flood zone: the numbers behind the threshold. */
export function readFlooded(buffer, leafCount) {
  const { head, columns: c } = unpack(buffer);
  const count = c[1].length;
  const leaf = new Uint16Array(count), row = new Uint16Array(count), share = new Float64Array(count);
  const firstOfLeaf = new Uint32Array(leafCount + 1);
  let no = 0;
  for (let i = 0; i < count; i++) {
    no += c[0][i];
    leaf[i] = no;
    row[i] = c[1][i];
    share[i] = c[3][i] / c[2][i];
    firstOfLeaf[no + 1] = i + 1;
  }
  for (let i = 1; i <= leafCount; i++) firstOfLeaf[i] = Math.max(firstOfLeaf[i], firstOfLeaf[i - 1]);
  const [light, wide] = head.steps;
  return {
    count, pin: head.pin, leaf, row, firstOfLeaf, share,
    area: c[2].map((v) => v / 100), covered: c[3].map((v) => v / 100), twice: c[4].map((v) => v / 100),
    touching: c[5], zones: c[6], town: c[7],
    outline: shapesFrom(c[8], c[9], c[10], c[11], light),
    flood: shapesFrom(c[12], c[13], c[14], c[15], wide),
  };
}

/* ---------- geometry ---------- */

/** Which side of the line a to b is c on? Positive is left. Exact for whole numbers. */
const side = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);

/** 1 inside, 0 on the line, -1 outside, by counting crossings (so a ring inside a ring is a hole). */
function inRings(shapes, firstRing, lastRing, x, y, near = 0) {
  let odd = false;
  for (let r = firstRing; r < lastRing; r++) {
    const from = shapes.firstCorner[r], to = shapes.firstCorner[r + 1];
    for (let i = from, j = to - 1; i < to; j = i++) {
      const ax = shapes.xs[j], ay = shapes.ys[j], bx = shapes.xs[i], by = shapes.ys[i];
      if (onSegment(ax, ay, bx, by, x, y, near)) return 0;
      if (ay > y !== by > y) {
        const s = side(ax, ay, bx, by, x, y);
        if (by > ay ? s > 0 : s < 0) odd = !odd;
      }
    }
  }
  return odd ? 1 : -1;
}

function onSegment(ax, ay, bx, by, x, y, near) {
  if (x < Math.min(ax, bx) - near || x > Math.max(ax, bx) + near || y < Math.min(ay, by) - near || y > Math.max(ay, by) + near) return false;
  const s = side(ax, ay, bx, by, x, y);
  return near ? Math.abs(s) <= near * Math.hypot(bx - ax, by - ay) : s === 0;
}

export const parcelHolds = (leaf, i, x, y) => inRings(leaf.parcels, leaf.parcels.firstRing[i], leaf.parcels.firstRing[i + 1], x, y);

/** Area in square feet from the corners. Holes run the other way round and take themselves off. */
export function parcelArea(leaf, i) {
  if (leaf.area[i] !== undefined) return leaf.area[i];
  const { firstRing, firstCorner, xs, ys } = leaf.parcels;
  let twice = 0;
  for (let r = firstRing[i]; r < firstRing[i + 1]; r++)
    for (let a = firstCorner[r], b = firstCorner[r + 1] - 1; a < firstCorner[r + 1]; b = a++) twice += (xs[b] - xs[0]) * (ys[a] - ys[0]) - (xs[a] - xs[0]) * (ys[b] - ys[0]);
  return Math.abs(twice) / 2 / UNITS_PER_FOOT ** 2;
}

/* ---------- the boundary ---------- */

export class BoundaryError extends Error {
  constructor(code, at) {
    super(code);
    this.code = code; // 'corners' | 'crosses' | 'small'
    this.at = at;
  }
}

export const LEAST_AREA = 1000; // square feet

export class Boundary {
  /** @param {[number, number][]} points corners in order, the first one not repeated */
  constructor(points) {
    const p = points.map(([x, y]) => [Math.round(x), Math.round(y)]).filter((q, i, all) => {
      const before = all[(i || all.length) - 1];
      return q[0] !== before[0] || q[1] !== before[1];
    });
    if (p.length < 3) throw new BoundaryError('corners');
    this.points = p;
    this.count = p.length;
    this.shapes = {
      firstCorner: [0, p.length],
      xs: Int32Array.from(p, (q) => q[0]),
      ys: Int32Array.from(p, (q) => q[1]),
    };
    const { xs, ys } = this.shapes;
    this.box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    const crossing = this.#crossing();
    if (crossing) throw new BoundaryError('crosses', crossing);
    let twice = 0;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) twice += (p[j][0] - p[0][0]) * (p[i][1] - p[0][1]) - (p[i][0] - p[0][0]) * (p[j][1] - p[0][1]);
    this.area = Math.abs(twice) / 2 / UNITS_PER_FOOT ** 2;
    if (this.area < LEAST_AREA) throw new BoundaryError('small');
  }

  /** Where the line meets itself, if it does. */
  #crossing() {
    const p = this.points, n = p.length;
    for (let i = 0; i < n; i++) {
      const a = p[i], b = p[(i + 1) % n], c = p[(i + 2) % n];
      // turning straight back over the line just drawn
      if (n > 3 || side(...a, ...b, ...c) === 0)
        if (side(...a, ...b, ...c) === 0 && (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]) < 0) return b;
      for (let k = i + 2; k < n; k++) {
        if (i === 0 && k === n - 1) continue;
        const d = p[k], e = p[(k + 1) % n];
        if (touch(...a, ...b, ...d, ...e)) return meet(a, b, d, e);
      }
    }
    return null;
  }

  /** 1 inside, 0 on the line, -1 outside */
  holds(x, y, near) {
    return inRings(this.shapes, 0, 1, x, y, near);
  }

  /** Is this box completely in, completely out, or does the line pass through it? */
  sort(x0, y0, x1, y1) {
    const b = this.box;
    if (x1 < b[0] || x0 > b[2] || y1 < b[1] || y0 > b[3]) return OUT;
    const { xs, ys } = this.shapes;
    for (let i = 0, j = this.count - 1; i < this.count; j = i++) if (segmentMeetsBox(xs[j], ys[j], xs[i], ys[i], x0, y0, x1, y1)) return ACROSS;
    return this.holds(x0, y0) > 0 ? IN : OUT;
  }
}

export const OUT = 0, ACROSS = 1, IN = 2;

function touch(ax, ay, bx, by, cx, cy, dx, dy) {
  const a = Math.sign(side(cx, cy, dx, dy, ax, ay)), b = Math.sign(side(cx, cy, dx, dy, bx, by));
  const c = Math.sign(side(ax, ay, bx, by, cx, cy)), d = Math.sign(side(ax, ay, bx, by, dx, dy));
  if (a * b < 0 && c * d < 0) return true;
  return (a === 0 && onSegment(cx, cy, dx, dy, ax, ay, 0)) || (b === 0 && onSegment(cx, cy, dx, dy, bx, by, 0))
    || (c === 0 && onSegment(ax, ay, bx, by, cx, cy, 0)) || (d === 0 && onSegment(ax, ay, bx, by, dx, dy, 0));
}

function meet(a, b, c, d) {
  const down = (b[0] - a[0]) * (d[1] - c[1]) - (b[1] - a[1]) * (d[0] - c[0]);
  if (!down) return b;
  const t = ((c[0] - a[0]) * (d[1] - c[1]) - (c[1] - a[1]) * (d[0] - c[0])) / down;
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
}

function segmentMeetsBox(ax, ay, bx, by, x0, y0, x1, y1) {
  if ((ax < x0 && bx < x0) || (ax > x1 && bx > x1) || (ay < y0 && by < y0) || (ay > y1 && by > y1)) return false;
  const a = side(ax, ay, bx, by, x0, y0), b = side(ax, ay, bx, by, x1, y0), c = side(ax, ay, bx, by, x1, y1), d = side(ax, ay, bx, by, x0, y1);
  return !((a > 0 && b > 0 && c > 0 && d > 0) || (a < 0 && b < 0 && c < 0 && d < 0));
}

/**
 * Do this parcel and the boundary share ground? Touching along a line or in a corner is not enough.
 *
 * Two outlines that properly cross always share some. If they never meet, one is inside the other or they are apart,
 * and a single corner tells which. Only when they touch without crossing are the outlines taken piece by piece.
 */
export function sharesGround(leaf, i, boundary) {
  const { firstRing, firstCorner, xs, ys } = leaf.parcels;
  const { xs: bx, ys: by } = boundary.shapes;
  const [x0, y0, x1, y1] = leaf.box.subarray(i * 4, i * 4 + 4);
  const lines = [];
  for (let k = 0, j = boundary.count - 1; k < boundary.count; j = k++) if (segmentMeetsBox(bx[j], by[j], bx[k], by[k], x0, y0, x1, y1)) lines.push(j, k);
  let touching = false;
  for (let r = firstRing[i]; r < firstRing[i + 1]; r++) {
    for (let k = firstCorner[r], j = firstCorner[r + 1] - 1; k < firstCorner[r + 1]; j = k++) {
      for (let l = 0; l < lines.length; l += 2) {
        const p = lines[l], q = lines[l + 1];
        const a = side(bx[p], by[p], bx[q], by[q], xs[j], ys[j]), b = side(bx[p], by[p], bx[q], by[q], xs[k], ys[k]);
        if ((a > 0 && b > 0) || (a < 0 && b < 0)) continue;
        const c = side(xs[j], ys[j], xs[k], ys[k], bx[p], by[p]), d = side(xs[j], ys[j], xs[k], ys[k], bx[q], by[q]);
        if ((c > 0 && d > 0) || (c < 0 && d < 0)) continue;
        if (a && b && c && d) return true;
        touching = true;
      }
    }
  }
  if (touching) return sharesGroundTouching(leaf, i, boundary, lines);
  for (let r = firstRing[i]; r < firstRing[i + 1]; r++) if (boundary.holds(xs[firstCorner[r]], ys[firstCorner[r]]) > 0) return true;
  return parcelHolds(leaf, i, bx[0], by[0]) > 0;
}

function sharesGroundTouching(leaf, i, boundary, lines) {
  const { firstRing, firstCorner, xs, ys } = leaf.parcels;
  const { xs: bx, ys: by } = boundary.shapes;
  const near = 1e-3; // a ten-thousandth of a foot, only for points between corners
  const inParcel = (x, y) => inRings(leaf.parcels, firstRing[i], firstRing[i + 1], x, y, near);
  const edges = [];
  for (let r = firstRing[i]; r < firstRing[i + 1]; r++) for (let k = firstCorner[r], j = firstCorner[r + 1] - 1; k < firstCorner[r + 1]; j = k++) edges.push([xs[j], ys[j], xs[k], ys[k]]);
  const limits = [];
  for (let l = 0; l < lines.length; l += 2) limits.push([bx[lines[l]], by[lines[l]], bx[lines[l + 1]], by[lines[l + 1]]]);
  // the middle of every piece of the parcel's outline between two places where it meets the boundary
  for (const e of edges)
    for (const [x, y] of middles(e, limits)) {
      const at = boundary.holds(x, y, near);
      if (at > 0) return true;
      if (at === 0) {
        // the two run along the same line here: is there ground of both on one side of it?
        const long = Math.hypot(e[2] - e[0], e[3] - e[1]), nx = (-(e[3] - e[1]) / long) * 0.05, ny = ((e[2] - e[0]) / long) * 0.05;
        if (inParcel(x + nx, y + ny) > 0 && boundary.holds(x + nx, y + ny) > 0) return true;
        if (inParcel(x - nx, y - ny) > 0 && boundary.holds(x - nx, y - ny) > 0) return true;
      }
    }
  for (const e of limits) for (const [x, y] of middles(e, edges)) if (inParcel(x, y) > 0) return true;
  return false;
}

function middles([ax, ay, bx, by], others) {
  const cuts = [0, 1], dx = bx - ax, dy = by - ay, long = dx * dx + dy * dy;
  for (const [cx, cy, ex, ey] of others) {
    const c = side(ax, ay, bx, by, cx, cy), e = side(ax, ay, bx, by, ex, ey);
    if ((c > 0 && e > 0) || (c < 0 && e < 0)) continue;
    if (c === 0) cuts.push(((cx - ax) * dx + (cy - ay) * dy) / long);
    if (e === 0) cuts.push(((ex - ax) * dx + (ey - ay) * dy) / long);
    if (c && e) {
      const x = cx + ((ex - cx) * c) / (c - e), y = cy + ((ey - cy) * c) / (c - e);
      cuts.push(((x - ax) * dx + (y - ay) * dy) / long);
    }
  }
  const t = cuts.filter((v) => v >= 0 && v <= 1).sort((p, q) => p - q);
  const out = [];
  for (let i = 1; i < t.length; i++) if ((t[i] - t[i - 1]) ** 2 * long > 1e-4) out.push([ax + ((t[i] + t[i - 1]) / 2) * dx, ay + ((t[i] + t[i - 1]) / 2) * dy]);
  return out;
}

/* ---------- the data and its questions ---------- */

export class Lab {
  /** @param {(name: string) => Promise<ArrayBuffer>} read gives an unzipped file of one version */
  constructor(manifest, read) {
    this.manifest = manifest;
    this.read = read;
    this.leaves = new Map(); // number -> promise of a leaf
    this.boxes = treeOver(Int32Array.from(manifest.leaves.flatMap((l) => l.box)));
  }

  async open() {
    this.flooded = readFlooded(await this.read('flooded.bin.gz'), this.manifest.leaves.length);
    return this;
  }

  leaf(no) {
    let it = this.leaves.get(no);
    if (!it) {
      it = this.read(`leaf/${String(no).padStart(3, '0')}.bin.gz`).then(readLeaf);
      it.catch(() => this.leaves.delete(no)); // so that a second try asks again
      this.leaves.set(no, it);
    }
    return it;
  }

  /**
   * Every parcel that shares ground with the boundary.
   *
   * The same test runs at every level: leaf, branch of 16 parcels, parcel. A box that is completely inside is taken
   * with all it holds, one that is completely outside is skipped, and only a box on the line is opened.
   */
  async query(boundary, { onLoad, alive = () => true } = {}) {
    const { manifest, flooded } = this;
    const inside = new Uint8Array(flooded.count);
    const work = { leaves: manifest.leaves.length, whole: 0, opened: 0, boxes: 0, exact: 0, parcels: 0, compute: 0, wait: 0 };
    let clock = now();
    const open = [];
    manifest.leaves.forEach((l, no) => {
      const where = boundary.sort(...l.box);
      work.boxes++;
      if (where === IN) {
        work.whole++;
        work.parcels += l.n;
        inside.fill(1, flooded.firstOfLeaf[no], flooded.firstOfLeaf[no + 1]);
      } else if (where === ACROSS) open.push(no);
    });
    work.opened = open.length;
    work.compute += now() - clock;

    clock = now();
    let ready = 0;
    onLoad?.(0, open.length);
    const leaves = await Promise.all(open.map((no) => this.leaf(no).then((l) => (onLoad?.(++ready, open.length), l))));
    work.wait = now() - clock;
    if (!alive()) return null;

    clock = now();
    leaves.forEach((leaf, k) => {
      const no = open[k], hit = new Uint8Array(leaf.count);
      this.#descend(leaf, leaf.tree.length - 1, 0, leaf.tree[leaf.tree.length - 1].length / 4, boundary, hit, work);
      for (let f = flooded.firstOfLeaf[no]; f < flooded.firstOfLeaf[no + 1]; f++) inside[f] = hit[flooded.row[f]];
    });
    const shares = flooded.share.filter((_, i) => inside[i]).sort();
    work.compute += now() - clock;
    return { inside, shares, parcels: work.parcels, work };
  }

  #descend(leaf, level, from, to, boundary, hit, work) {
    const box = leaf.tree[level];
    for (let i = from; i < Math.min(to, box.length / 4); i++) {
      work.boxes++;
      let where = boundary.sort(box[i * 4], box[i * 4 + 1], box[i * 4 + 2], box[i * 4 + 3]);
      if (where === OUT) continue;
      if (level) {
        if (where === ACROSS) this.#descend(leaf, level - 1, i * FAN, (i + 1) * FAN, boundary, hit, work);
        else {
          const all = Math.min(leaf.count, (i + 1) * FAN ** level);
          hit.fill(1, i * FAN ** level, all);
          work.parcels += all - i * FAN ** level;
        }
        continue;
      }
      if (where === ACROSS) {
        work.exact++;
        if (!sharesGround(leaf, i, boundary)) continue;
      }
      hit[i] = 1;
      work.parcels++;
    }
  }

  /** The parcels under a point, smallest first. */
  async at(x, y) {
    const found = [];
    for (let no = 0; no < this.manifest.leaves.length; no++) {
      const b = this.manifest.leaves[no].box;
      if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue;
      const leaf = await this.leaf(no);
      const look = (level, from, to) => {
        const box = leaf.tree[level];
        for (let i = from; i < Math.min(to, box.length / 4); i++) {
          if (x < box[i * 4] || x > box[i * 4 + 2] || y < box[i * 4 + 1] || y > box[i * 4 + 3]) continue;
          if (level) look(level - 1, i * FAN, (i + 1) * FAN);
          else if (parcelHolds(leaf, i, x, y) >= 0) found.push({ leaf: no, row: i, area: parcelArea(leaf, i) });
        }
      };
      look(leaf.tree.length - 1, 0, leaf.tree[leaf.tree.length - 1].length / 4);
    }
    return found.sort((a, b) => a.area - b.area);
  }

  /** Row in the flooded table, or -1 for a parcel with no ground in a flood zone. */
  floodedRow(no, row) {
    const f = this.flooded;
    for (let i = f.firstOfLeaf[no]; i < f.firstOfLeaf[no + 1]; i++) if (f.row[i] === row) return i;
    return -1;
  }

  /** Everything the inspector shows about one parcel. */
  async parcel(no, row) {
    const leaf = await this.leaf(no), f = this.flooded, i = this.floodedRow(no, row), wet = i >= 0;
    const area = wet ? f.area[i] : parcelArea(leaf, row);
    const [x0, y0, x1, y1] = leaf.box.subarray(row * 4, row * 4 + 4);
    return {
      leaf: no, row, flooded: i, pin: leaf.pin[row], town: leaf.town[row], use: leaf.use[row], acres: leaf.acres[row], area,
      covered: wet ? f.covered[i] : 0, share: wet ? f.share[i] : 0, twice: wet ? f.twice[i] : 0, touching: wet ? f.touching[i] : 0,
      zones: wet ? this.manifest.zones.filter((_, b) => f.zones[i] & (1 << b)) : [],
      box: [x0, y0, x1, y1], rings: ringsOf(leaf.parcels, row),
    };
  }

  /** Flood shapes and outlines of neighbours around a box, for the drawing in the inspector. */
  async around(box) {
    const flood = [], near = [];
    const [x0, y0, x1, y1] = box;
    for (let no = 0; no < this.manifest.leaves.length; no++) {
      const { box: b, cell: c } = this.manifest.leaves[no];
      const cell = !(x1 < c[0] || x0 > c[2] || y1 < c[1] || y0 > c[3]), own = !(x1 < b[0] || x0 > b[2] || y1 < b[1] || y0 > b[3]);
      if (!cell && !own) continue;
      const leaf = await this.leaf(no);
      if (cell) {
        leaf.floodBox ??= boxesOf(leaf.flood);
        for (let i = 0; i < leaf.flood.count; i++) if (meets(leaf.floodBox, i, box)) flood.push(ringsOf(leaf.flood, i));
      }
      if (own) for (let i = 0; i < leaf.count && near.length < 400; i++) if (meets(leaf.box, i, box)) near.push(...ringsOf(leaf.parcels, i));
    }
    return { flood, near };
  }

  /** Finds a parcel by its number. Leaves are opened only if it has no ground in a flood zone. */
  async find(pin, near) {
    const i = this.flooded.pin.indexOf(pin);
    if (i >= 0) return { leaf: this.flooded.leaf[i], row: this.flooded.row[i] };
    if (!near) return null;
    for (let no = 0; no < this.manifest.leaves.length; no++) {
      const b = this.manifest.leaves[no].box;
      if (near[2] < b[0] || near[0] > b[2] || near[3] < b[1] || near[1] > b[3]) continue;
      const row = (await this.leaf(no)).pin.indexOf(pin);
      if (row >= 0) return { leaf: no, row };
    }
    return null;
  }
}

const meets = (box, i, [x0, y0, x1, y1]) => !(box[i * 4] > x1 || box[i * 4 + 2] < x0 || box[i * 4 + 1] > y1 || box[i * 4 + 3] < y0);

export function ringsOf(shapes, i) {
  const out = [];
  for (let r = shapes.firstRing[i]; r < shapes.firstRing[i + 1]; r++) {
    const a = shapes.firstCorner[r], b = shapes.firstCorner[r + 1], ring = new Int32Array((b - a) * 2);
    for (let c = a; c < b; c++) {
      ring[(c - a) * 2] = shapes.xs[c];
      ring[(c - a) * 2 + 1] = shapes.ys[c];
    }
    out.push(ring);
  }
  return out;
}

/** How many of these (sorted) shares are at least this much? A binary search: the parcels are not looked at again. */
export function countAtLeast(sorted, share) {
  let low = 0, high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid] >= share) high = mid;
    else low = mid + 1;
  }
  return sorted.length - low;
}

const now = () => performance.now();
