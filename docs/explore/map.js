import earcut from '../earcut.js';
import { degrees, lonLat } from './grid.js';

/**
 * The map itself. Land, flood zones and parcels are drawn with WebGL2, lettering and lines on top with a plain canvas.
 *
 * The share of every parcel sits in a small texture, so moving the threshold changes one number and nothing else:
 * no parcel is looked at again and nothing is sent to the graphics card.
 */

const INK = '#282c20', PAPER = '#f4f4ed', LIME = '#d2ff00';
const colour = (hex, a = 1) => [...[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255), a];
const GROUND = colour('#e3e5d5'), LOT = colour('#f6f6ef'), WATER = colour('#c3d3cf'), WAVES = colour('#6f9390');
const LOW = colour('#7f8a5f'), HIGH = colour('#2a2f20');
const DETAIL = 0.055; // pixels per foot from which single parcels are worth drawing. A sharp screen can show them sooner
const DOTS = 0.028; // below this a parcel is less than a pixel and becomes a dot

const FLAT = [`#version 300 es
layout(location=0) in vec2 at;
uniform vec2 scale, shift;
void main() { gl_Position = vec4(at * scale + shift, 0, 1); }`, `#version 300 es
precision highp float;
uniform vec4 fill; uniform vec4 waves; // waves: offset x, offset y, gap between lines, thickness. No gap: plain
out vec4 o;
void main() {
  if (waves.z == 0.) { o = vec4(fill.rgb * fill.a, fill.a); return; }
  vec2 p = gl_FragCoord.xy + waves.xy;
  float line = p.y / waves.z, row = floor(line), long_ = waves.z * 5.;
  float across = abs(fract(line) - .5) * waves.z - waves.w * .5;
  float along = abs(fract(p.x / long_ + mod(row, 2.) * .5) - .5) * long_ - long_ * .38;
  float a = clamp(.5 - max(across, along), 0., 1.) * fill.a;
  o = vec4(fill.rgb * a, a);
}`];

const PARCELS = [`#version 300 es
layout(location=0) in vec2 at; layout(location=1) in uint row;
uniform vec2 scale, shift; uniform highp sampler2D info; uniform float least, speck; uniform vec4 wave;
out float share, ink;
void main() {
  vec4 v = texelFetch(info, ivec2(int(row) & 255, int(row) >> 8), 0);
  share = v.r;
  ink = 1. - smoothstep(wave.z - wave.w, wave.z, distance(at, wave.xy));
  gl_PointSize = speck;
  gl_Position = v.g > .5 && v.r >= least ? vec4(at * scale + shift, 0, 1) : vec4(2, 2, 2, 1);
}`, `#version 300 es
precision highp float;
in float share, ink; uniform vec4 low, high;
out vec4 o;
void main() { if (ink < .02) discard; vec4 c = mix(low, high, share); o = vec4(c.rgb, 1) * ink * c.a; }`];

export class FieldMap extends EventTarget {
  constructor(top) {
    super();
    // WebGL paints on a canvas of its own, which is then laid under the lettering. One canvas on the page means that
    // the two can never be a frame apart
    const base = (this.base = document.createElement('canvas'));
    this.top = top;
    this.view = { x: 0, y: 0, k: 0.01 };
    this.pad = { left: 0, right: 0, top: 0, bottom: 0 };
    this.least = 0.25;
    this.framed = true; // a frame with ticks and room for panels at the sides
    this.wave = 1e9;
    this.sheets = new Map(); // leaf number -> its shapes on the graphics card
    this.drift = [0, 0];
    this.still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.fine = matchMedia('(pointer: fine)').matches;
    const gl = base.getContext('webgl2', { antialias: true, stencil: true, alpha: false, powerPreference: 'high-performance' });
    if (!gl) throw Object.assign(new Error('WebGL2 is not available'), { code: 'webgl' });
    this.gl = gl;
    this.pen = top.getContext('2d', { alpha: false });
    base.addEventListener('webglcontextlost', (e) => (e.preventDefault(), this.dispatchEvent(new Event('lost'))));
    this.flat = this.#program(FLAT, ['scale', 'shift', 'fill', 'waves']);
    this.ink = this.#program(PARCELS, ['scale', 'shift', 'info', 'least', 'speck', 'wave', 'low', 'high']);
    new ResizeObserver(() => this.#resize()).observe(top);
    this.#resize();
    this.#gestures();
  }

  /* ---------- what is on it ---------- */

  load({ manifest, table, parcels, flood }) {
    for (const s of this.sheets.values()) this.#drop(s);
    this.sheets.clear();
    this.manifest = manifest;
    this.table = table;
    this.towns = manifest.towns.filter((t) => t.rings).map((t) => ({
      ...t, words: t.name.replace(/ (Borough|Township|City)$/, '').toUpperCase(), box: boxOfRings(t.rings), spot: null,
    }));
    const b = manifest.leaves.map((l) => l.box);
    this.home = [0, 1].map((i) => Math.min(...b.map((q) => q[i]))).concat([2, 3].map((i) => Math.max(...b.map((q) => q[i]))));
    const n = table.pin.length;
    this.info = this.#texture(n);
    this.wide = { origin: [0, 0], land: this.#shape(parcels), flood: this.#shape(flood), firstCut: parcels.firstCut };
    // one dot per parcel, for when parcels are smaller than a pixel
    const at = new Float32Array(n * 2), row = Uint16Array.from({ length: n }, (_, i) => i), many = new Uint32Array(n);
    for (let c = 0; c < parcels.row.length; c++) {
      const r = parcels.row[c];
      at[r * 2] += parcels.at[c * 2];
      at[r * 2 + 1] += parcels.at[c * 2 + 1];
      many[r]++;
    }
    for (let i = 0; i < n; i++) if (many[i]) (at[i * 2] /= many[i]), (at[i * 2 + 1] /= many[i]);
    this.wide.dots = this.#shape({ at, row });
    this.setInside(new Uint8Array(n));
  }

  /** Which of the flooded parcels are in the area */
  setInside(inside) {
    this.inside = inside;
    this.#fillTexture(this.info, this.table.share, inside);
    for (const [no, s] of this.sheets) if (s.land) this.#insideOf(no, s);
    this.ask();
  }

  #insideOf(no, s) {
    const { firstOfLeaf, row } = this.table, inside = new Uint8Array(s.share.length);
    for (let i = firstOfLeaf[no]; i < firstOfLeaf[no + 1]; i++) inside[row[i]] = this.inside[i];
    this.#fillTexture(s.info, s.share, inside);
  }

  /** @param {{points: [number, number][], bad?: boolean, at?: [number, number]}|null} loop */
  setLoop(loop) {
    this.loop = loop;
    if (this.veil) this.gl.deleteVertexArray(this.veil.vao);
    this.veil = null;
    if (loop && !loop.bad) {
      const [ox, oy] = loop.points[0], far = 6e5;
      const flat = [-far, -far, far, -far, far, far, -far, far, ...loop.points.flatMap(([x, y]) => [(x - ox) / 10, (y - oy) / 10])];
      this.veil = { origin: [ox, oy], ...this.#shape({ at: Float32Array.from(flat), cut: Uint32Array.from(earcut(flat, [4])) }) };
    }
    this.ask();
  }

  /** Parcels turn to ink from the middle of the area outwards. */
  ripple() {
    if (this.still || !this.loop) return;
    const xs = this.loop.points.map((p) => p[0]), ys = this.loop.points.map((p) => p[1]);
    const x = (Math.min(...xs) + Math.max(...xs)) / 2, y = (Math.min(...ys) + Math.max(...ys)) / 2;
    this.waveAt = [x, y];
    const far = Math.hypot(Math.max(...xs) - x, Math.max(...ys) - y) / 10 + 2500, from = performance.now();
    const run = (t) => {
      const p = Math.min(1, (t - from) / 900);
      this.wave = p < 1 ? far * 1.35 * (1 - (1 - p) ** 2) : 1e9;
      this.soft = far * 0.3;
      this.ask();
      if (p < 1) this.waving = requestAnimationFrame(run);
    };
    cancelAnimationFrame(this.waving);
    this.waving = requestAnimationFrame(run);
  }

  /** Fetches single parcels for the part in view, once it is close enough to see them. */
  #sheetsInView() {
    if (!this.manifest || this.view.k < this.detail) return [];
    const { width: w, height: h } = this, [x0, y1] = this.toLand(0, 0), [x1, y0] = this.toLand(w, h);
    const out = [];
    this.manifest.leaves.forEach(({ cell: c, box: b }, no) => {
      if ((x0 < c[2] && x1 > c[0] && y0 < c[3] && y1 > c[1]) || (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1])) out.push(no);
    });
    return out;
  }

  #fetchSheets(list) {
    const mx = this.view.x, my = this.view.y;
    const wanted = list.filter((no) => !this.sheets.has(no)).map((no) => {
      const c = this.manifest.leaves[no].box;
      return [Math.hypot((c[0] + c[2]) / 2 - mx, (c[1] + c[3]) / 2 - my), no];
    }).sort((p, q) => p[0] - q[0]).slice(0, 6);
    for (const [, no] of wanted) {
      const s = { used: performance.now() };
      this.sheets.set(no, s);
      this.getSheet(no).then((m) => {
        if (this.sheets.get(no) !== s) return;
        const c = this.manifest.leaves[no].cell, o = m.origin, r = c.map((v, i) => (v - o[i % 2]) / 10);
        Object.assign(s, {
          origin: o, share: m.share, info: this.#texture(m.share.length), land: this.#shape(m.parcels), flood: this.#shape(m.flood), since: performance.now(),
          cell: this.#shape({ at: Float32Array.from([r[0], r[1], r[2], r[1], r[2], r[3], r[0], r[3]]), cut: Uint32Array.from([0, 1, 2, 0, 2, 3]) }),
        });
        this.#insideOf(no, s);
        this.ask();
      }).catch(() => {
        // try again after a while, not on every frame
        setTimeout(() => this.sheets.get(no) === s && (this.sheets.delete(no), this.ask()), 4000);
      });
    }
    if (this.sheets.size > 90) {
      const old = [...this.sheets].filter(([no, s]) => s.land && !list.includes(no)).sort((p, q) => p[1].used - q[1].used).slice(0, 30);
      for (const [no, s] of old) this.#drop(s), this.sheets.delete(no);
    }
  }

  /* ---------- where on it ---------- */

  toScreen(x, y) {
    const { view: v } = this;
    return [this.width / 2 + ((x - v.x) / 10) * v.k, this.height / 2 - ((y - v.y) / 10) * v.k];
  }

  toLand(sx, sy) {
    const { view: v } = this;
    return [v.x + ((sx - this.width / 2) / v.k) * 10, v.y - ((sy - this.height / 2) / v.k) * 10];
  }

  /** Moves until a box fills the part of the map that no panel covers. */
  fit([x0, y0, x1, y1], { room = 28, closest = 1.2, quick = false } = {}) {
    const p = this.pad, w = Math.max(80, this.width - p.left - p.right - room * 2), h = Math.max(80, this.height - p.top - p.bottom - room * 2);
    const k = Math.min(closest, w / Math.max(1, (x1 - x0) / 10), h / Math.max(1, (y1 - y0) / 10));
    this.fly({ x: (x0 + x1) / 2 - ((p.left - p.right) / 2 / k) * 10, y: (y0 + y1) / 2 - ((p.bottom - p.top) / 2 / k) * 10, k }, quick);
  }

  /** Brings a parcel into the free part of the map, no closer than needed to make it out. */
  reveal(box) {
    const p = this.pad, v = this.view, wide = (Math.max(box[2] - box[0], box[3] - box[1]) / 10) * v.k;
    const k = wide < 14 ? Math.min(0.6, Math.max(this.detail * 1.6, (v.k * 44) / Math.max(wide, 0.01))) : v.k;
    const [x0, y0] = this.toScreen(box[0], box[3]), [x1, y1] = this.toScreen(box[2], box[1]), side = this.framed ? 40 : 14;
    if (k === v.k && x0 > p.left + 8 && x1 < this.width - p.right - side && y0 > p.top + 8 && y1 < this.height - p.bottom - 14) return;
    const mx = (box[0] + box[2]) / 2, my = (box[1] + box[3]) / 2;
    this.fly({ k, x: mx - ((p.left - p.right) / 2 / k) * 10, y: my - ((p.bottom - p.top) / 2 / k) * 10 });
  }

  fly(to, quick) {
    cancelAnimationFrame(this.flying);
    const from = { ...this.view }, start = performance.now();
    if (quick || this.still || !this.manifest) return this.#set(to);
    const far = Math.hypot(to.x - from.x, to.y - from.y) / 10 * Math.min(from.k, to.k) + Math.abs(Math.log(to.k / from.k)) * 400;
    const time = Math.min(1100, 250 + far * 0.7);
    const run = (t) => {
      const p = Math.min(1, (t - start) / time), e = p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2;
      const k = from.k * (to.k / from.k) ** e;
      // the middle follows the zoom, so that the ground seems to move at one pace
      const m = Math.abs(to.k / from.k - 1) < 0.01 ? e : (1 / k - 1 / from.k) / (1 / to.k - 1 / from.k);
      this.#set({ x: from.x + (to.x - from.x) * m, y: from.y + (to.y - from.y) * m, k });
      if (p < 1) this.flying = requestAnimationFrame(run);
    };
    this.flying = requestAnimationFrame(run);
  }

  zoom(by, sx = this.width / 2 + (this.pad.left - this.pad.right) / 2, sy = this.height / 2 + (this.pad.top - this.pad.bottom) / 2, slow = false) {
    const k = this.#limit(this.view.k * by), [x, y] = this.toLand(sx, sy);
    const to = { k, x: x - ((sx - this.width / 2) / k) * 10, y: y + ((sy - this.height / 2) / k) * 10 };
    if (slow) this.fly(to);
    else this.#set(to);
  }

  move(dx, dy) {
    this.#set({ ...this.view, x: this.view.x - (dx / this.view.k) * 10, y: this.view.y + (dy / this.view.k) * 10 });
  }

  settle() {
    clearTimeout(this.settling);
    if (this.manifest) this.settling = setTimeout(() => this.#settleNames(), 160);
  }

  #limit(k) {
    if (!this.manifest) return k;
    const [w, h] = this.manifest.size;
    return Math.min(4, Math.max(Math.min(this.width / (w / 10), this.height / (h / 10)) * 0.7, k));
  }

  #set(to) {
    const from = this.view, k = this.#limit(to.k), [w, h] = this.manifest?.size ?? [1e9, 1e9];
    this.view = { x: Math.min(w, Math.max(0, to.x)), y: Math.min(h, Math.max(0, to.y)), k };
    // the little waves travel with the ground when it is moved and hold still when it is scaled
    this.drift[0] += ((this.view.x - from.x) / 10) * k;
    this.drift[1] += ((this.view.y - from.y) / 10) * k;
    this.ask();
    this.settle();
    this.dispatchEvent(new Event('move'));
  }

  #resize() {
    const r = Math.min(2, devicePixelRatio || 1), { clientWidth: w, clientHeight: h } = this.top;
    if (!w || !h) return;
    const before = this.width;
    Object.assign(this, { width: w, height: h, r, detail: r >= 1.75 ? DETAIL * 0.6 : DETAIL });
    for (const c of [this.base, this.top]) (c.width = Math.round(w * r)), (c.height = Math.round(h * r));
    this.draw();
    if (before && before !== w) this.dispatchEvent(new Event('resize'));
  }

  ask() {
    this.asked ??= requestAnimationFrame(() => ((this.asked = null), this.draw()));
  }

  /* ---------- drawing ---------- */

  draw() {
    const { gl, view: v } = this;
    gl.viewport(0, 0, this.base.width, this.base.height);
    gl.clearColor(...GROUND);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    if (this.manifest) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const list = this.#sheetsInView();
      this.#fetchSheets(list);
      const near = list.map((no) => [no, this.sheets.get(no)]).filter(([, s]) => s?.land);
      const shown = new Set(near.map(([no]) => no));
      for (const [, s] of near) s.used = performance.now();

      // land, water, parcel lines
      gl.useProgram(this.flat.it);
      this.#flat(this.wide, this.wide.flood, WATER);
      for (const [, s] of near) this.#flat(s, s.cell, GROUND);
      for (const [, s] of near) this.#flat(s, s.land, LOT);
      gl.blendFunc(gl.DST_COLOR, gl.ZERO); // water is laid over the land like a wash
      for (const [, s] of near) this.#flat(s, s.flood, WATER);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const waves = v.k > 0.012 ? 0.9 : 0;
      const wet = () => {
        if (!waves) return;
        if (shown.size < list.length || !list.length) this.#flat(this.wide, this.wide.flood, [...WAVES.slice(0, 3), waves], true);
        for (const [, s] of near) this.#flat(s, s.flood, [...WAVES.slice(0, 3), waves], true);
      };
      const all = list.length && shown.size === list.length;
      if (all || !list.length) wet();
      const lines = Math.min(1, (v.k - this.detail) / 0.12);
      for (const [, s] of near) this.#flat(s, s.land, [...colour(INK).slice(0, 3), 0.1 + 0.26 * lines], false, true);
      if (this.veil) this.#flat(this.veil, this.veil, [...colour(PAPER).slice(0, 3), 0.6]);

      // the answer
      gl.enable(gl.STENCIL_TEST);
      gl.stencilFunc(gl.ALWAYS, 1, 1);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
      gl.useProgram(this.ink.it);
      gl.uniform1f(this.ink.least, this.least);
      gl.uniform4fv(this.ink.low, LOW);
      gl.uniform4fv(this.ink.high, HIGH);
      const { firstOfLeaf } = this.table, first = this.wide.firstCut;
      let from = 0;
      for (const no of [...shown].sort((p, q) => p - q)) {
        this.#answer(this.wide, this.wide.land, this.info, from, first[firstOfLeaf[no]]);
        from = first[firstOfLeaf[no + 1]];
      }
      this.#answer(this.wide, this.wide.land, this.info, from, first[first.length - 1]);
      if (v.k < DOTS) this.#answer(this.wide, this.wide.dots, this.info, 0, this.table.pin.length, 'dots');
      for (const [, s] of near) this.#answer(s, s.land, s.info, 0, s.land.cuts);
      gl.stencilFunc(gl.EQUAL, 1, 1);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      gl.useProgram(this.flat.it);
      if (v.k > DOTS) wet();
      gl.disable(gl.STENCIL_TEST);
      if (near.length) {
        gl.useProgram(this.ink.it);
        const edge = [...colour(PAPER).slice(0, 3), 0.25 + 0.55 * lines];
        gl.uniform4fv(this.ink.low, edge);
        gl.uniform4fv(this.ink.high, edge);
        for (const [, s] of near) this.#answer(s, s.land, s.info, 0, s.land.edges, 'edges');
      }
    }
    this.#letter();
  }

  #place(program, [ox, oy]) {
    const { gl, view: v } = this, sx = (2 * v.k) / this.width, sy = (2 * v.k) / this.height;
    gl.uniform2f(program.scale, sx, sy);
    gl.uniform2f(program.shift, ((ox - v.x) / 10) * sx, ((oy - v.y) / 10) * sy);
  }

  #flat(sheet, shape, fill, waves = false, edges = false) {
    const { gl, flat, r } = this;
    if (!(edges ? shape.edges : shape.cuts)) return;
    this.#place(flat, sheet.origin);
    gl.uniform4fv(flat.fill, fill);
    const gap = 5.5 * r;
    gl.uniform4f(flat.waves, (this.drift[0] * r) % (gap * 5), (this.drift[1] * r) % (gap * 2) + gap * 2, waves ? gap : 0, 0.95 * r);
    gl.bindVertexArray(edges ? shape.lines : shape.vao);
    gl.drawElements(edges ? gl.LINES : gl.TRIANGLES, edges ? shape.edges : shape.cuts, gl.UNSIGNED_INT, 0);
  }

  #answer(sheet, shape, info, from, to, how) {
    const { gl, ink } = this;
    if (to <= from) return;
    this.#place(ink, sheet.origin);
    gl.bindTexture(gl.TEXTURE_2D, info.it);
    const [wx, wy] = this.waveAt ?? [0, 0];
    gl.uniform4f(ink.wave, (wx - sheet.origin[0]) / 10, (wy - sheet.origin[1]) / 10, this.wave, this.soft ?? 1);
    gl.uniform1f(ink.speck, (this.view.k < 0.008 ? 1.7 : 2.2) * this.r);
    gl.bindVertexArray(how === 'edges' ? shape.lines : shape.vao);
    if (how === 'dots') gl.drawArrays(gl.POINTS, from, to - from);
    else gl.drawElements(how ? gl.LINES : gl.TRIANGLES, to - from, gl.UNSIGNED_INT, from * 4);
  }

  /* ---------- lettering, lines, the frame ---------- */

  #letter() {
    const { pen: c, r, width: w, height: h, view: v } = this;
    c.setTransform(r, 0, 0, r, 0, 0);
    c.drawImage(this.base, 0, 0, w, h);
    if (!this.manifest) return;
    this.#townLines(c);
    if (this.over && !this.drawing) this.#outline(c, this.over.rings, 1.5);
    if (this.picked) this.#picked(c, this.picked);
    if (this.loop) this.#loop(c, this.loop);
    if (this.drawing) this.#sketch(c);
    this.#townNames(c);
    if (this.picked) this.#leader(c);
    if (this.framed) this.#frame(c);
  }

  #trace(c, ring) {
    for (let i = 0; i < ring.length; i += 2) {
      const [x, y] = this.toScreen(ring[i], ring[i + 1]);
      if (i) c.lineTo(x, y);
      else c.moveTo(x, y);
    }
    c.closePath();
  }

  #townLines(c) {
    c.beginPath();
    for (const t of this.towns) for (const ring of t.rings) this.#trace(c, ring);
    c.strokeStyle = 'rgba(40,44,32,.55)';
    c.lineWidth = 1;
    c.setLineDash([9, 3, 1.5, 3, 1.5, 3]); // the usual line for a civil boundary
    c.stroke();
    c.setLineDash([]);
  }

  /**
   * A town's name stands in the middle of the town. When that is out of sight, it moves to the roomiest place that can
   * be seen, off the area in question if possible. Worked out when the map comes to rest.
   */
  #settleNames() {
    const p = this.pad, y0 = p.top + 30, y1 = this.height - p.bottom - 30;
    for (const t of this.towns) {
      const half = (t.wide ?? 140) / 2 + 12, x0 = p.left + half, x1 = this.width - p.right - half;
      t.spot = null;
      t.hidden = false;
      const [mx, my] = this.toScreen(...t.at);
      if (mx > x0 && mx < x1 && my > y0 && my < y1) continue;
      const [a, b] = this.toLand(x0, y1), [d, e] = this.toLand(x1, y0);
      if (t.box[0] > d || t.box[2] < a || t.box[1] > e || t.box[3] < b) continue;
      let best = 0;
      t.hidden = true;
      for (let i = 0; i <= 14; i++)
        for (let j = 0; j <= 8; j++) {
          const sx = x0 + ((x1 - x0) * i) / 14, sy = y0 + ((y1 - y0) * j) / 8, [x, y] = this.toLand(sx, sy);
          if (!holds(t.rings, x, y)) continue;
          let room = Math.min(90, ((Math.sqrt(nearest(t.rings, x, y)) / 10) * this.view.k));
          if (this.loop && holds([this.loop.points.flat()], x, y)) room *= 0.4;
          room -= Math.hypot(sx - (x0 + x1) / 2, sy - (y0 + y1) / 2) * 0.03;
          if (room > best) (best = room), (t.spot = [x, y]), (t.hidden = false);
        }
    }
    this.ask();
  }

  #townNames(c) {
    const { view: v } = this, taken = [];
    if (this.picked && this.card) {
      const [x, y] = this.toScreen(...this.picked.spot);
      taken.push([x - 12, y - 14, this.width, y + 14]);
    }
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.lineJoin = 'round';
    for (const t of [...this.towns].sort((p, q) => q.room - p.room)) {
      const [x, y] = this.toScreen(...(t.spot ?? t.at)), room = (t.room / 10) * v.k;
      const size = Math.min(15, Math.max(9, room / 7));
      c.font = `600 ${size}px "Mona Sans", sans-serif`;
      c.fontStretch = 'expanded';
      c.letterSpacing = `${size * 0.16}px`;
      const wide = (t.wide = c.measureText(t.words).width);
      if (t.hidden || room < 15 || wide > room * 2.6 || x < -wide || x > this.width + wide || y < 0 || y > this.height) continue;
      const box = [x - wide / 2 - 6, y - size, x + wide / 2 + 6, y + size];
      if (taken.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
      taken.push(box);
      c.strokeStyle = 'rgba(244,244,237,.86)';
      c.lineWidth = 4;
      c.strokeText(t.words, x, y);
      c.fillStyle = 'rgba(40,44,32,.82)';
      c.fillText(t.words, x, y);
    }
    c.letterSpacing = '0px';
    c.fontStretch = 'normal';
  }

  #outline(c, rings, wide) {
    c.beginPath();
    for (const ring of rings) this.#trace(c, ring);
    c.strokeStyle = INK;
    c.lineWidth = wide;
    c.lineJoin = 'round';
    c.stroke();
  }

  #picked(c, p) {
    c.save();
    c.beginPath();
    for (const ring of p.rings) this.#trace(c, ring);
    c.fillStyle = LIME;
    c.fill('evenodd');
    c.clip('evenodd');
    c.beginPath();
    for (const shape of p.flood) for (const ring of shape) this.#trace(c, ring);
    c.fillStyle = 'rgba(40,44,32,.3)';
    c.fill('evenodd');
    c.restore();
    this.#outline(c, p.rings, 2.2);
  }

  #loop(c, { points, bad, at }) {
    c.beginPath();
    this.#trace(c, points.flat());
    c.lineJoin = 'round';
    if (bad) {
      c.strokeStyle = INK;
      c.lineWidth = 2;
      c.setLineDash([3, 6]);
      c.stroke();
      c.setLineDash([]);
      if (at) {
        const [x, y] = this.toScreen(...at);
        c.beginPath();
        c.arc(x, y, 13, 0, 7);
        c.lineWidth = 2.5;
        c.stroke();
      }
      return;
    }
    c.strokeStyle = INK;
    c.lineWidth = 5;
    c.stroke();
    c.strokeStyle = LIME;
    c.lineWidth = 2.6;
    c.stroke();
  }

  #sketch(c) {
    const { points, pointer } = this.drawing, all = points.map((p) => this.toScreen(...p));
    if (pointer && points.length) all.push(pointer);
    if (!all.length) return;
    c.lineJoin = c.lineCap = 'round';
    c.beginPath();
    all.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
    if (all.length > 2) {
      c.save();
      c.fillStyle = 'rgba(210,255,0,.16)';
      c.fill();
      c.restore();
    }
    c.strokeStyle = INK;
    c.lineWidth = 5;
    c.stroke();
    c.strokeStyle = LIME;
    c.lineWidth = 2.6;
    c.stroke();
    if (all.length > 2) {
      c.beginPath();
      c.moveTo(...all[all.length - 1]);
      c.lineTo(...all[0]);
      c.setLineDash([2, 6]);
      c.strokeStyle = INK;
      c.lineWidth = 1.6;
      c.stroke();
      c.setLineDash([]);
    }
    if (!this.drawing.dragging)
      all.slice(0, points.length).forEach(([x, y], i) => {
        c.beginPath();
        c.arc(x, y, i ? 3.5 : 6, 0, 7);
        c.fillStyle = i ? INK : LIME;
        c.fill();
        c.lineWidth = 1.6;
        c.strokeStyle = INK;
        c.stroke();
      });
    c.lineCap = 'butt';
  }

  /** A line from the parcel to its description, as on the plates of a field guide. */
  #leader(c) {
    const card = this.card?.getBoundingClientRect(), p = this.picked;
    if (!card?.width || !this.framed) return;
    const [x, y] = this.toScreen(...p.spot), end = [card.left, Math.max(card.top + 34, Math.min(card.bottom - 30, y))];
    if (x > card.left - 8 || x < this.pad.left || y < 0 || y > this.height) return;
    c.beginPath();
    c.arc(x, y, 3.2, 0, 7);
    c.fillStyle = INK;
    c.fill();
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(Math.max(x, end[0] - Math.min(90, (end[0] - x) * 0.5)), end[1]);
    c.lineTo(...end);
    c.strokeStyle = PAPER;
    c.lineWidth = 3.4;
    c.stroke();
    c.strokeStyle = INK;
    c.lineWidth = 1.2;
    c.stroke();
  }

  #frame(c) {
    const { width: w, height: h, manifest: m } = this, e = 20;
    c.fillStyle = PAPER;
    c.beginPath();
    c.rect(0, 0, w, h);
    c.rect(e, e, w - 2 * e, h - 2 * e);
    c.fill('evenodd');
    c.strokeStyle = INK;
    c.lineWidth = 1;
    c.strokeRect(e - 0.5, e - 0.5, w - 2 * e + 1, h - 2 * e + 1);
    const deg = (sx, sy) => {
      const [x, y] = this.toLand(sx, sy);
      return lonLat(m.origin[0] + x / 10, m.origin[1] + y / 10);
    };
    const steps = [1, 2, 5, 10, 20, 30, 60, 120, 300, 600].map((s) => s / 3600);
    c.fillStyle = INK;
    c.font = '500 9.5px "Mona Sans", sans-serif';
    c.textBaseline = 'middle';
    const side = (a, b, long, k, put) => {
      const from = deg(...a)[k], to = deg(...b)[k], step = steps.find((s) => (s / Math.abs(to - from)) * long > 120) ?? steps[9];
      for (let t = Math.ceil(Math.min(from, to) / step); t * step < Math.max(from, to); t++) put(((t * step - from) / (to - from)) * long, degrees(t * step, step));
      for (let t = Math.ceil((Math.min(from, to) / step) * 5); (t * step) / 5 < Math.max(from, to); t++) put((((t * step) / 5 - from) / (to - from)) * long);
    };
    const tick = (x0, y0, x1, y1) => (c.beginPath(), c.moveTo(x0, y0), c.lineTo(x1, y1), c.stroke());
    for (const top of [true, false])
      side([e, top ? e : h - e], [w - e, top ? e : h - e], w - 2 * e, 0, (d, text) => {
        const y = top ? e : h - e, out = top ? -1 : 1;
        tick(e + d, y, e + d, y + out * (text ? 6 : 3));
        if (text && d > 40 && d < w - 2 * e - 40) (c.textAlign = 'left'), c.fillText(text, e + d + 4, y + out * 10.5);
      });
    for (const left of [true, false])
      side([left ? e : w - e, h - e], [left ? e : w - e, e], h - 2 * e, 1, (d, text) => {
        const x = left ? e : w - e, out = left ? -1 : 1, y = h - e - d;
        tick(x, y, x + out * (text ? 6 : 3), y);
        if (!text || d < 60 || d > h - 2 * e - 60) return;
        c.save();
        c.translate(x + out * 10.5, y - 4);
        c.rotate(-Math.PI / 2);
        c.textAlign = 'left';
        c.fillText(text, 0, 0);
        c.restore();
      });
  }

  /* ---------- hands ---------- */

  #gestures() {
    const { top } = this, down = new Map();
    let pinch = null, moved = 0, last = [], held = null;
    const at = (e) => {
      const b = top.getBoundingClientRect();
      return [e.clientX - b.left, e.clientY - b.top];
    };
    top.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      cancelAnimationFrame(this.flying);
      this.touched = true;
      try {
        top.setPointerCapture(e.pointerId);
      } catch { /* a pointer that is gone already */ }
      down.set(e.pointerId, at(e));
      moved = 0;
      held = at(e);
      last = [[...at(e), performance.now()]];
      if (down.size === 2) {
        pinch = spread(down);
        if (this.drawing?.dragging) (this.drawing.dragging = false), (this.drawing.points = []);
      }
    });
    top.addEventListener('pointermove', (e) => {
      const p = at(e), was = down.get(e.pointerId);
      if (!was) {
        if (this.drawing) (this.drawing.pointer = p), this.ask();
        else if (e.pointerType === 'mouse') this.dispatchEvent(new CustomEvent('hover', { detail: p }));
        return;
      }
      down.set(e.pointerId, p);
      moved = Math.max(moved, Math.hypot(p[0] - held[0], p[1] - held[1]));
      if (down.size === 2) {
        const now = spread(down);
        this.move(now.x - pinch.x, now.y - pinch.y);
        this.zoom(now.d / pinch.d, now.x, now.y);
        pinch = now;
      } else if (this.drawing) {
        if (moved < 6 || pinch) return;
        if (!this.drawing.dragging) Object.assign(this.drawing, { dragging: true, pointer: null, points: this.drawing.points.length ? this.drawing.points : [this.toLand(...held)] });
        this.drawing.points.push(...(e.getCoalescedEvents?.().length ? e.getCoalescedEvents() : [e]).map((q) => this.toLand(...at(q))));
        this.ask();
      } else if (moved > 3) {
        this.move(p[0] - was[0], p[1] - was[1]);
        last.push([...p, performance.now()]);
        if (last.length > 6) last.shift();
      }
    });
    const up = (e) => {
      if (!down.delete(e.pointerId)) return;
      if (down.size) return;
      const p = at(e), pinched = pinch;
      pinch = null;
      if (e.type === 'pointercancel') {
        if (this.drawing) (this.drawing.dragging = false), (this.drawing.points = []), this.ask();
        return;
      }
      if (this.drawing) {
        if (pinched) return;
        if (this.drawing.dragging) return this.#drawn();
        const { points } = this.drawing, first = points.length && this.toScreen(...points[0]);
        if (points.length > 2 && Math.hypot(p[0] - first[0], p[1] - first[1]) < 14) return this.#drawn();
        points.push(this.toLand(...p));
        this.drawing.pointer = null;
        this.ask();
        this.dispatchEvent(new Event('corner'));
        return;
      }
      if (pinched) return;
      if (moved <= 5) return void this.dispatchEvent(new CustomEvent('pick', { detail: { screen: p, land: this.toLand(...p) } }));
      // let go while moving: glide
      const [a, b] = [last[0], last[last.length - 1]], dt = b[2] - a[2];
      if (this.still || dt < 8 || performance.now() - b[2] > 60) return;
      let vx = (b[0] - a[0]) / dt, vy = (b[1] - a[1]) / dt, t0 = performance.now();
      const glide = (t) => {
        const d = Math.min(40, t - t0);
        t0 = t;
        this.move(vx * d, vy * d);
        vx *= 0.94 ** (d / 16);
        vy *= 0.94 ** (d / 16);
        if (Math.hypot(vx, vy) > 0.02) this.flying = requestAnimationFrame(glide);
      };
      this.flying = requestAnimationFrame(glide);
    };
    top.addEventListener('pointerup', up);
    top.addEventListener('pointercancel', up);
    top.addEventListener('pointerleave', () => this.dispatchEvent(new CustomEvent('hover', { detail: null })));
    top.addEventListener('dblclick', (e) => {
      if (this.drawing) return this.drawing.points.length > 2 ? this.#drawn() : undefined;
      this.zoom(e.shiftKey ? 0.5 : 2, ...at(e), true);
    });
    top.addEventListener('wheel', (e) => {
      e.preventDefault();
      cancelAnimationFrame(this.flying);
      this.touched = true;
      const by = e.deltaMode ? e.deltaY * 18 : e.deltaY;
      this.zoom(Math.exp(-Math.max(-120, Math.min(120, by)) * (e.ctrlKey ? 0.01 : 0.0022)), ...at(e));
    }, { passive: false });
    top.addEventListener('keydown', (e) => {
      const step = 90, keys = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      if (keys[e.key]) this.move(...keys[e.key]);
      else if (e.key === '+' || e.key === '=') this.zoom(1.5, undefined, undefined, true);
      else if (e.key === '-') this.zoom(1 / 1.5, undefined, undefined, true);
      else if (e.key === 'Enter' && this.drawing?.points.length > 2) this.#drawn();
      else return;
      e.preventDefault();
    });
  }

  startDrawing() {
    this.drawing = { points: [], pointer: null, dragging: false };
    this.over = null;
    this.ask();
  }

  stopDrawing() {
    this.drawing = null;
    this.ask();
  }

  #drawn() {
    const { points, dragging } = this.drawing;
    this.stopDrawing();
    this.dispatchEvent(new CustomEvent('drawn', { detail: { points, free: dragging, px: 10 / this.view.k } }));
  }

  /* ---------- the graphics card ---------- */

  #program([vertex, fragment], names) {
    const { gl } = this, it = gl.createProgram();
    for (const [kind, text] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
      const s = gl.createShader(kind);
      gl.shaderSource(s, text);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(s));
      gl.attachShader(it, s);
    }
    gl.linkProgram(it);
    return Object.assign({ it }, Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(it, n)])));
  }

  #shape({ at, row, cut, line }) {
    const { gl } = this, buffers = [];
    const hold = (kind, data) => {
      const b = gl.createBuffer();
      gl.bindBuffer(kind, b);
      gl.bufferData(kind, data, gl.STATIC_DRAW);
      buffers.push(b);
      return b;
    };
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const p = hold(gl.ARRAY_BUFFER, at);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    let q = null;
    if (row) {
      q = hold(gl.ARRAY_BUFFER, row);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_SHORT, 0, 0);
    }
    if (cut) hold(gl.ELEMENT_ARRAY_BUFFER, cut);
    let lines = null;
    if (line) {
      lines = gl.createVertexArray();
      gl.bindVertexArray(lines);
      gl.bindBuffer(gl.ARRAY_BUFFER, p);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      if (q) {
        gl.bindBuffer(gl.ARRAY_BUFFER, q);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_SHORT, 0, 0);
      }
      hold(gl.ELEMENT_ARRAY_BUFFER, line);
    }
    gl.bindVertexArray(null);
    return { vao, lines, buffers, cuts: cut?.length ?? 0, edges: line?.length ?? 0 };
  }

  #texture(rows) {
    const { gl } = this, it = gl.createTexture(), high = Math.max(1, Math.ceil(rows / 256));
    gl.bindTexture(gl.TEXTURE_2D, it);
    for (const p of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, p, gl.NEAREST);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32F, 256, high);
    return { it, data: new Float32Array(256 * high * 2), high };
  }

  #fillTexture(t, share, inside) {
    const { gl } = this;
    for (let i = 0; i < share.length; i++) (t.data[i * 2] = share[i]), (t.data[i * 2 + 1] = inside[i]);
    gl.bindTexture(gl.TEXTURE_2D, t.it);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, t.high, gl.RG, gl.FLOAT, t.data);
  }

  #drop(s) {
    const { gl } = this;
    for (const shape of [s.land, s.flood, s.cell]) {
      if (!shape) continue;
      gl.deleteVertexArray(shape.vao);
      if (shape.lines) gl.deleteVertexArray(shape.lines);
      for (const b of shape.buffers) gl.deleteBuffer(b);
    }
    if (s.info) gl.deleteTexture(s.info.it);
  }
}

const boxOfRings = (rings) => {
  const out = [Infinity, Infinity, -Infinity, -Infinity];
  for (const r of rings) for (let i = 0; i < r.length; i += 2) {
    out[0] = Math.min(out[0], r[i]);
    out[1] = Math.min(out[1], r[i + 1]);
    out[2] = Math.max(out[2], r[i]);
    out[3] = Math.max(out[3], r[i + 1]);
  }
  return out;
};

function holds(rings, x, y) {
  let odd = false;
  for (const r of rings)
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2)
      if (r[i + 1] > y !== r[j + 1] > y && x < ((r[j] - r[i]) * (y - r[i + 1])) / (r[j + 1] - r[i + 1]) + r[i]) odd = !odd;
  return odd;
}

/** Squared distance to the nearest line */
function nearest(rings, x, y) {
  let best = Infinity;
  for (const r of rings)
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      const dx = r[i] - r[j], dy = r[i + 1] - r[j + 1], t = Math.max(0, Math.min(1, ((x - r[j]) * dx + (y - r[j + 1]) * dy) / (dx * dx + dy * dy || 1)));
      best = Math.min(best, (r[j] + t * dx - x) ** 2 + (r[j + 1] + t * dy - y) ** 2);
    }
  return best;
}

function spread(down) {
  const [a, b] = [...down.values()];
  return { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2, d: Math.max(1, Math.hypot(a[0] - b[0], a[1] - b[1])) };
}
