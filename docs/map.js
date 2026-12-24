/** The third full run in results/spatial_runs.jsonl, in seconds. */
const RUN = { read: 7.9, towns: 15.3, flood: 70.6, write: 8.3 };
const TOTAL = 103;
const FASTER = 10;
const MATCHED = 370175;

const $ = (id) => document.getElementById(id);
const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const mix = (a, b, t) => a + (b - a) * t;
const ease = (t) => t * t * (3 - 2 * t);
const count = (n) => Math.round(n).toLocaleString("en-US");

const LAND = ["#ffd865", "#f9a9bd", "#fbb06a", "#cfc0f2", "#fff4d2", "#f98f78"];
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

const info = await (await fetch("map.json")).json();
const FEET = info.step;
const MIDDLE = info.size.map((s) => s / 2);
for (const [i, t] of info.towns.entries()) t.id = i;
const short = (name) => name.replace(/ (Township|Borough|City)$/, "");
const towns = info.towns.filter((t) => t.parcels > 100);
for (const t of [...towns].sort((a, b) => a.name.localeCompare(b.name))) $("town").add(new Option(short(t.name) + (/^(East Windsor|Hopewell)/.test(t.name) ? t.name.replace(short(t.name), "") : ""), t.id));

const gl = $("map").getContext("webgl2", { antialias: true });
if (!gl) $("words").textContent = "This map needs WebGL 2, which is off in this browser. The numbers are in the paper.";

/* ── Drawing ── */

const vertex = `#version 300 es
uniform mat4 uView; uniform vec2 uMiddle; uniform float uClock, uTime, uShadow; uniform vec3 uLand[6]; uniform float uTown[40]; uniform float uPixel;
layout(location=0) in vec4 aPlace; layout(location=1) in vec4 aKind;
out vec3 vLand; out vec2 vAt; out float vWet; flat out float vIn;
const float READ = ${RUN.read.toFixed(1)}, TOWNS = ${RUN.towns.toFixed(1)}, FLOOD = ${RUN.flood.toFixed(1)};
float turn(float start, float len, float when) { return clamp((uClock - start - when * len) / 6.0, 0.0, 1.0); }
void main() {
  float cell = aKind.z / 255.0, own = aKind.w / 255.0, town = aKind.x, wet = aKind.y / 255.0;
  // Read: the parcels land on the table.
  float come = turn(-1.0, READ, cell * 0.7 + own * 0.3);
  come = 1.0 - pow(1.0 - come, 3.0);
  // Match: each town takes its colour.
  float named = town < 40.0 ? turn(READ, TOWNS - 4.0, fract(town * 0.618) * 0.75 + own * 0.25) : 0.0;
  // Flood join: cell by cell, and what floods goes under.
  float tested = turn(READ + TOWNS, FLOOD - 6.0, cell * 0.94 + own * 0.06);
  float sink = wet > 0.0 ? tested * tested * (3.0 - 2.0 * tested) : 0.0;
  vec2 size = mix(vec2(0.0), vec2(1.0), come);
  vec2 p = aPlace.zw + (aPlace.xy - aPlace.zw) * size - uMiddle;
  float hop = sin(named * 3.1416) * 300.0 + sin(tested * 3.1416) * 170.0 * step(wet, 0.0);
  float z = (1.0 - come) * (1800.0 + own * 3000.0) + hop + 90.0 * (1.0 - sink);
  if (uShadow > 0.5) { p += vec2(0.55, -0.75) * z * (0.4 + uPixel * 0.09); z = 0.0; }
  int c = town < 40.0 ? int(uTown[int(town)]) : 4;
  vec3 land = mix(vec3(0.985, 0.985, 0.97), uLand[c], named) * (0.93 + 0.1 * own);
  land = mix(land, vec3(1.0), sin(tested * 3.1416) * 0.55);
  vLand = land; vAt = p; vWet = sink * (0.55 + 0.45 * sqrt(wet)); vIn = come;
  gl_Position = uView * vec4(p.x, p.y, z, 1.0);
}`;
const fragment = `#version 300 es
precision highp float;
uniform float uTime, uShadow, uPixel;
in vec3 vLand; in vec2 vAt; in float vWet; flat in float vIn; out vec4 o;
void main() {
  if (vIn <= 0.0) discard;
  if (uShadow > 0.5) { o = vec4(0.25, 0.56, 0.74, 1.0); return; }
  // Lines on the water, a steady width on the screen however close the map is.
  float gap = exp2(floor(log2(uPixel * 9.0 + 1.0)) + 1.0);
  float wave = vAt.y + sin(vAt.x / gap * 0.7 + uTime * 0.9) * gap * 0.22 + sin(vAt.x / gap * 0.23 - uTime * 0.5) * gap * 0.3;
  float line = smoothstep(0.30, 0.40, abs(fract(wave / gap + uTime * 0.06) - 0.5));
  // Up close it is waves, from far away it is ink.
  vec3 water = mix(vec3(0.09, 0.27, 0.80), vec3(0.42, 0.66, 1.0), line * (1.0 - smoothstep(6.0, 22.0, uPixel) * 0.9));
  o = vec4(mix(vLand, water, smoothstep(0.15, 0.75, vWet)), 1.0);
}`;
let program, uniform, triangles;
let map = null;
if (gl) {
  program = gl.createProgram();
  for (const [type, text] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, text);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error(gl.getShaderInfoLog(s));
    gl.attachShader(program, s);
  }
  gl.linkProgram(program);
  gl.useProgram(program);
  uniform = Object.fromEntries(["uView", "uMiddle", "uClock", "uTime", "uShadow", "uLand", "uTown", "uPixel"].map((n) => [n, gl.getUniformLocation(program, n)]));
  gl.uniform3fv(uniform.uLand, LAND.flatMap(rgb));
  gl.uniform1fv(uniform.uTown, Array.from({ length: 40 }, (_, i) => info.towns[i]?.colour ?? 4));
  gl.uniform2fv(uniform.uMiddle, MIDDLE);
}

/* ── Camera ── */

/** Where it looks, in map units from the middle, how far away it is, how it leans and how it is turned. */
let whole = null;
const home = () => (whole ??= fit());
addEventListener("resize", () => (whole = null));

/** As near as it can get with both counties between the title and the controls. */
function fit() {
  const tall = innerWidth < innerHeight;
  const e = { x: 0, y: 0, far: 70000, lean: 0.62, turn: tall ? -0.55 : -0.12 };
  if (!map) return e;
  const some = Array.from({ length: 900 }, (_, i) => map.first[Math.floor((i / 900) * info.parcels)] * 4);
  const top = $("words").getBoundingClientRect().bottom * (tall ? 1 : 0.42) + 6;
  const box = [innerWidth * 0.035, top, innerWidth * 0.965, $("again").getBoundingClientRect().top - 12];
  for (let round = 0; round < 24; round++) {
    const v = view(e);
    const at = some.map((i) => project(v, map.place[i] - MIDDLE[0], map.place[i + 1] - MIDDLE[1]));
    const [x0, y0, x1, y1] = [Math.min(...at.map((q) => q[0])), Math.min(...at.map((q) => q[1])), Math.max(...at.map((q) => q[0])), Math.max(...at.map((q) => q[1]))];
    const [mx, my] = [(x0 + x1) / 2, (y0 + y1) / 2];
    const [from, to] = [ground(v, mx, my), ground(v, (box[0] + box[2]) / 2, (box[1] + box[3]) / 2)];
    e.x += (from[0] - to[0]) * 0.8;
    e.y += (from[1] - to[1]) * 0.8;
    e.far *= Math.max((x1 - x0) / (box[2] - box[0]), (y1 - y0) / (box[3] - box[1])) ** 0.7;
  }
  return e;
}
/** Lots on both banks of the Raritan, New Brunswick on one side and Highland Park on the other. */
const close = { x: 0, y: 0, far: 3400, lean: 0.86, turn: 0.5 };
{
  const [nb, hp] = ["New Brunswick City", "Highland Park Borough"].map((n) => info.towns.find((t) => t.name === n).at);
  close.x = mix(nb[0], hp[0], 0.62) - MIDDLE[0];
  close.y = mix(nb[1], hp[1], 0.62) - MIDDLE[1];
}
const eye = { ...close };
let aim = null; // where somebody has moved it
let clock = calm ? TOTAL : 0;
let time = 0;
let ran = 0; // seconds on the page since the run began
let done = calm;

function view(e) {
  const f = 1 / Math.tan(0.3);
  const aspect = innerWidth / innerHeight;
  const [near, end] = [e.far * 0.05, e.far * 8];
  const [cl, sl, ct, st] = [Math.cos(e.lean), Math.sin(e.lean), Math.cos(e.turn), Math.sin(e.turn)];
  // Turn about the point it looks at, lean back, step away, then perspective.
  const row = [
    [ct, st, 0, -(ct * e.x + st * e.y)],
    [-st * cl, ct * cl, sl, -(-st * cl * e.x + ct * cl * e.y)],
    [st * sl, -ct * sl, cl, -(st * sl * e.x - ct * sl * e.y) - e.far],
  ];
  const [a, b] = [(end + near) / (near - end), (2 * end * near) / (near - end)];
  const m = [row[0].map((v) => (v * f) / Math.max(1, aspect) * (aspect < 1 ? 1 / aspect : 1)), row[1].map((v) => v * f * (aspect > 1 ? 1 : 1)), row[2].map((v, i) => v * a + (i === 3 ? b : 0)), row[2].map((v) => -v)];
  m[0] = row[0].map((v) => (v * f) / aspect);
  return { m, flat: new Float32Array([0, 1, 2, 3].flatMap((c) => m.map((r) => r[c]))) };
}
const project = ({ m }, x, y, z = 0) => {
  const [X, Y, , W] = m.map((r) => r[0] * x + r[1] * y + r[2] * z + r[3]);
  return [((X / W + 1) / 2) * innerWidth, ((1 - Y / W) / 2) * innerHeight, W];
};
/** The point of the map under a point of the screen. */
function ground(v, sx, sy) {
  const [nx, ny] = [(sx / innerWidth) * 2 - 1, 1 - (sy / innerHeight) * 2];
  const [r0, r1, , r3] = v.m;
  const [a, b, e] = [r0[0] - nx * r3[0], r0[1] - nx * r3[1], nx * r3[3] - r0[3]];
  const [c, d, f] = [r1[0] - ny * r3[0], r1[1] - ny * r3[1], ny * r3[3] - r1[3]];
  const det = a * d - b * c;
  return [(e * d - b * f) / det, (a * f - e * c) / det];
}

/* ── Every frame ── */

let picked = -1;
function draw() {
  const ratio = Math.min(devicePixelRatio, 2);
  const [w, h] = [Math.round(innerWidth * ratio), Math.round(innerHeight * ratio)];
  for (const c of [$("map"), $("names")]) if (c.width !== w || c.height !== h) [c.width, c.height] = [w, h];
  const v = view(eye);
  if (gl && triangles) {
    gl.viewport(0, 0, w, h);
    gl.clearColor(...rgb("#8fd0ee"), 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniformMatrix4fv(uniform.uView, false, v.flat);
    gl.uniform1f(uniform.uClock, clock);
    gl.uniform1f(uniform.uTime, time);
    gl.uniform1f(uniform.uPixel, (eye.far * 0.62) / innerHeight);
    for (const shadow of [1, 0]) {
      gl.uniform1f(uniform.uShadow, shadow);
      gl.drawElements(gl.TRIANGLES, triangles, gl.UNSIGNED_INT, 0);
    }
  }
  const pen = $("names").getContext("2d");
  pen.setTransform(ratio, 0, 0, ratio, 0, 0);
  pen.clearRect(0, 0, innerWidth, innerHeight);
  const shown = clamp((clock - RUN.read - RUN.towns + 3) / 5);
  if (shown > 0) {
    const taken = [];
    pen.textAlign = "center";
    pen.textBaseline = "middle";
    pen.lineJoin = "round";
    for (const t of [...towns].sort((a, b) => b.area - a.area)) {
      const [x, y, away] = project(v, t.at[0] - MIDDLE[0], t.at[1] - MIDDLE[1]);
      const size = clamp((Math.sqrt(t.area) * 5280) / FEET / away * innerHeight * 0.17, 0, 34);
      if (size < 9.5 || away <= 0) continue;
      const name = short(t.name).toUpperCase();
      pen.font = `800 ${size}px Overpass, sans-serif`;
      pen.letterSpacing = `${size * 0.1}px`;
      const half = pen.measureText(name).width / 2 + 5;
      if (taken.some((o) => Math.abs(o.x - x) < o.half + half && Math.abs(o.y - y) < (o.size + size) * 0.62)) continue;
      taken.push({ x, y, half, size });
      pen.globalAlpha = shown;
      pen.strokeStyle = "#ffffffcc";
      pen.lineWidth = size * 0.26;
      pen.strokeText(name, x, y);
      pen.fillStyle = "#12203f";
      pen.fillText(name, x, y);
    }
  }
  if (picked >= 0 && map) {
    pen.globalAlpha = 1;
    pen.strokeStyle = "#12203f";
    pen.lineWidth = 3;
    pen.lineJoin = "round";
    pen.beginPath();
    for (let i = map.first[picked]; i < map.first[picked + 1]; i++) {
      const [x, y] = project(v, map.place[i * 4] - MIDDLE[0], map.place[i * 4 + 1] - MIDDLE[1], 90);
      if (i === map.first[picked]) pen.moveTo(x, y);
      else pen.lineTo(x, y);
    }
    pen.closePath();
    pen.stroke();
  }
}

function tell() {
  const [a, b, c] = [RUN.read, RUN.read + RUN.towns, RUN.read + RUN.towns + RUN.flood];
  let [n, words] = [0, ""];
  if (clock < a) [n, words] = [info.parcels * ease(clamp(clock / a)), "parcels read from the file"];
  else if (clock < b) [n, words] = [MATCHED * ease(clamp((clock - a) / RUN.towns)), "matched to their town"];
  else [n, words] = [info.flooded * clamp((clock - b) / RUN.flood), clock < c ? "touch a flood zone so far" : "of 370,205 parcels touch a flood zone"];
  $("number").textContent = count(n);
  $("words").textContent = words;
  $("clock").firstElementChild.textContent = Math.floor(clock);
}

function tick(dt) {
  time += dt;
  if (!triangles) return;
  if (!done) {
    ran += dt;
    clock = Math.min(TOTAL, ran * FASTER);
    if (clock >= TOTAL && ran > TOTAL / FASTER) done = true;
    tell();
  }
  let goal = aim;
  if (!goal) {
    // Out from the lots to both counties while it runs.
    const t = ease(clamp((ran - 0.7) / 4.2));
    const all = home();
    goal = Object.fromEntries(Object.keys(all).map((k) => [k, k === "far" ? close.far * (all.far / close.far) ** t : mix(close[k], all[k], t ** (k === "x" || k === "y" ? 0.5 : 1))]));
    goal.turn += Math.sin(time * 0.22) * 0.05 + (1 - t) * time * 0.02;
    if (calm) goal = home();
    Object.assign(eye, goal);
  } else {
    const k = calm ? 1 : 1 - Math.exp(-dt * (goal.quick ? 14 : 2.6));
    for (const key of ["x", "y", "lean", "turn"]) eye[key] += (goal[key] - eye[key]) * k;
    eye.far *= (goal.far / eye.far) ** k;
  }
}

let before = performance.now();
function frame(now) {
  const dt = clamp((now - before) / 1000, 0, 0.05);
  before = now;
  tick(dt);
  draw();
  requestAnimationFrame(frame);
}

/* ── Hands ── */

function run() {
  ran = 0;
  clock = 0;
  done = false;
  picked = -1;
  $("here").hidden = true;
  aim = null;
  $("town").value = "";
}
$("again").onclick = run;
$("town").onchange = (e) => {
  const t = info.towns[e.target.value];
  aim = t ? { x: t.at[0] - MIDDLE[0], y: t.at[1] - MIDDLE[1], far: Math.max(4500, (Math.sqrt(t.area) * 5280 * 2.7) / FEET), lean: 0.75, turn: 0.25 } : home();
};
const hand = { fingers: new Map(), moved: 0, gap: 0 };
const el = $("map");
const grab = () => (aim = { ...(aim ?? eye), x: aim?.x ?? eye.x, y: aim?.y ?? eye.y, quick: true });
el.addEventListener("pointerdown", (e) => {
  el.setPointerCapture(e.pointerId);
  hand.fingers.set(e.pointerId, [e.clientX, e.clientY]);
  hand.moved = 0;
});
el.addEventListener("pointermove", (e) => {
  const was = hand.fingers.get(e.pointerId);
  if (!was) {
    if (e.pointerType === "mouse") look(e.clientX, e.clientY);
    return;
  }
  const now = [e.clientX, e.clientY];
  if (hand.fingers.size === 1) {
    hand.moved += Math.hypot(now[0] - was[0], now[1] - was[1]);
    if (hand.moved > 4) {
      grab();
      const v = view(eye);
      const [a, b] = [ground(v, ...was), ground(v, ...now)];
      aim.x += a[0] - b[0];
      aim.y += a[1] - b[1];
    }
  } else {
    const other = [...hand.fingers].find(([id]) => id !== e.pointerId)[1];
    const gap = Math.hypot(now[0] - other[0], now[1] - other[1]) / Math.max(1, Math.hypot(was[0] - other[0], was[1] - other[1]));
    zoom(1 / gap, (now[0] + other[0]) / 2, (now[1] + other[1]) / 2);
    hand.moved = 99;
  }
  hand.fingers.set(e.pointerId, now);
});
const lift = (e) => {
  hand.fingers.delete(e.pointerId);
  if (e.type === "pointerup" && hand.moved <= 4) look(e.clientX, e.clientY);
};
el.addEventListener("pointerup", lift);
el.addEventListener("pointercancel", lift);
el.addEventListener("wheel", (e) => {
  e.preventDefault();
  zoom(Math.exp(e.deltaY * 0.0015), e.clientX, e.clientY);
}, { passive: false });
function zoom(by, sx, sy) {
  grab();
  const [gx, gy] = ground(view(eye), sx, sy);
  const far = clamp(aim.far * by, 900, 90000);
  const real = far / aim.far;
  aim.x = gx + (aim.x - gx) * real;
  aim.y = gy + (aim.y - gy) * real;
  aim.far = far;
  aim.lean = clamp(0.9 - Math.log(far / 900) * 0.07, 0.55, 0.9);
}

/** The parcel under the pointer. */
function look(sx, sy) {
  if (!map || clock < RUN.read) return;
  const [gx, gy] = ground(view(eye), sx, sy);
  const [x, y] = [gx + MIDDLE[0], gy + MIDDLE[1]];
  picked = -1;
  for (const p of map.bins.get(Math.floor(x / 300) + Math.floor(y / 300) * 4096) ?? []) {
    let inside = false;
    const [from, to] = [map.first[p], map.first[p + 1]];
    for (let i = from, j = to - 1; i < to; j = i++) {
      const [xi, yi, xj, yj] = [map.place[i * 4], map.place[i * 4 + 1], map.place[j * 4], map.place[j * 4 + 1]];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    if (inside) {
      picked = p;
      break;
    }
  }
  const box = $("here");
  box.hidden = picked < 0;
  if (picked < 0) return;
  const at = map.first[picked];
  let area = 0;
  for (let i = at, j = map.first[picked + 1] - 1; i < map.first[picked + 1]; j = i++) area += map.place[j * 4] * map.place[i * 4 + 1] - map.place[i * 4] * map.place[j * 4 + 1];
  const acres = (Math.abs(area) / 2) * (FEET * FEET) / 43560;
  const town = info.towns[map.kind[at * 4]]?.name ?? "No town";
  const wet = map.kind[at * 4 + 1];
  box.textContent = `${town}, about ${acres < 10 ? acres.toFixed(2) : count(acres)} acres. ${wet ? `${Math.max(1, Math.round((wet / 255) * 100))}% of it is in a flood zone.` : "Not in a flood zone."}`;
  box.style.transform = `translate(${clamp(sx + 16, 8, innerWidth - box.offsetWidth - 8)}px, ${clamp(sy - box.offsetHeight - 14, 8, innerHeight)}px)`;
}

if (gl) {
  const worker = new Worker("cut.js", { type: "module" });
  worker.postMessage({ url: new URL("parcels.bin.gz", location.href).href, parcels: info.parcels, corners: info.corners, cells: 5000 / FEET, size: info.size });
  worker.onerror = () => ($("words").textContent = "The parcels did not load. Please refresh the page.");
  worker.onmessage = ({ data }) => {
    map = data;
    for (const [i, array] of [data.place, data.kind].entries()) {
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, array, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, i ? gl.UNSIGNED_BYTE : gl.UNSIGNED_SHORT, false, 0, 0);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data.cut, gl.STATIC_DRAW);
    triangles = data.cut.length;
    // Parcels by the 1,000 foot squares they touch, for finding the one under the pointer.
    map.bins = new Map();
    for (let p = 0; p < info.parcels; p++) {
      let [x0, y0, x1, y1] = [65535, 65535, 0, 0];
      for (let i = data.first[p]; i < data.first[p + 1]; i++) {
        x0 = Math.min(x0, data.place[i * 4]);
        x1 = Math.max(x1, data.place[i * 4]);
        y0 = Math.min(y0, data.place[i * 4 + 1]);
        y1 = Math.max(y1, data.place[i * 4 + 1]);
      }
      for (let y = Math.floor(y0 / 300); y <= y1 / 300; y++)
        for (let x = Math.floor(x0 / 300); x <= x1 / 300; x++) {
          const key = x + y * 4096;
          if (!map.bins.has(key)) map.bins.set(key, []);
          map.bins.get(key).push(p);
        }
    }
    whole = null;
    window.ready = true;
    if (calm) tell();
  };
}
window.camera = { eye, close, home, fly: (to) => (aim = to) };
requestAnimationFrame(frame);
