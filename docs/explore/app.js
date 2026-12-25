import { countAtLeast } from './engine.js';
import { LinkError, readLink, writeLink } from './link.js';
import { tidy } from './loop.js';
import { FieldMap } from './map.js';

const $ = (id) => document.getElementById(id);
const n = (v) => Math.round(v).toLocaleString('en-US');
/** Rounded down, so that 24.96% never reads as 25% */
const percent = (s) => (s > 0 && s < 0.001 ? 'under 0.1%' : `${(Math.floor(s * 1000 + 1e-7) / 10).toFixed(s >= 1 || s === 0 ? 0 : 1)}%`);
const phone = matchMedia('(max-width: 760px), (max-width: 1000px) and (orientation: portrait)');

const USES = {
  1: 'vacant land', 2: 'residential', '3A': 'farm with a house', '3B': 'farmland', '4A': 'commercial', '4B': 'industrial', '4C': 'apartments',
  '5A': 'railroad', '5B': 'railroad', '6A': 'telephone', '6B': 'petroleum pipeline', '15A': 'public school', '15B': 'other school', '15C': 'public property',
  '15D': 'church or charity', '15E': 'cemetery', '15F': 'other tax exempt',
};

/* ---------- the worker ---------- */

const worker = new Worker('worker.js', { type: 'module' });
const waiting = new Map();
let asked = 0;
worker.onmessage = ({ data: { id, out, error, progress } }) => {
  const w = waiting.get(id);
  if (!w) return;
  if (progress) return w.tell?.(progress);
  waiting.delete(id);
  if (error) w.no(Object.assign(new Error(error.message), error));
  else w.yes(out);
};
worker.onerror = (e) => {
  for (const w of waiting.values()) w.no(Object.assign(new Error(e.message), { code: 'broken' }));
  waiting.clear();
};
const ask = (job, rest = {}, tell) => new Promise((yes, no) => {
  waiting.set(++asked, { yes, no, tell });
  worker.postMessage({ id: asked, job, ...rest });
});

/* ---------- state ---------- */

const s = {
  least: 25,
  area: null, // { id, name, points } in whole numbers of the dataset
  result: null, version: null, table: null, manifest: null, picked: null, turn: 0,
};
let map, areas = [];

const toWorld = (p) => p.map(([x, y]) => [x + s.manifest.origin[0] * 10, y + s.manifest.origin[1] * 10]);
const toData = (p) => p.map(([x, y]) => [x - s.manifest.origin[0] * 10, y - s.manifest.origin[1] * 10]);

const link = () => writeLink({ version: s.version, least: s.least, points: toWorld(s.area.points), pin: s.picked?.pin });

function remember(push) {
  if (!s.area || !s.result) return;
  const hash = link();
  if (hash === location.hash) return;
  history[push ? 'pushState' : 'replaceState'](null, '', hash);
}
let later;
const rememberSoon = () => (clearTimeout(later), (later = setTimeout(remember, 250)));

/* ---------- words ---------- */

function say(text, button, act) {
  const box = $('notice');
  box.hidden = !text;
  if (!text) return;
  box.firstElementChild.textContent = text;
  const b = box.querySelector('button');
  b.hidden = !button;
  b.textContent = button ?? '';
  b.onclick = act ?? null;
}

function progress(ready, of) {
  const p = $('progress');
  p.hidden = !of || ready >= of;
  p.style.setProperty('--done', of ? ready / of : 0);
}

/* ---------- the question ---------- */

async function run(area, { fit = true, push = true, quick = false, pin = null } = {}) {
  const turn = ++s.turn, before = { area: s.area, result: s.result };
  clearTimeout(later);
  if (push) remember(); // a threshold set a moment ago belongs to the area being left
  s.area = area;
  s.result = null;
  close(true);
  document.body.classList.add('asking');
  say('');
  marks();
  map.setLoop({ points: area.points });
  if (fit) map.fit(boxOf(area.points), { quick }), (map.touched = false);
  const slow = setTimeout(() => turn === s.turn && ($('count').innerHTML = '<b>&hellip;</b> <span>loading the parcels on your line</span>'), 220);
  try {
    const r = await ask('query', { points: area.points }, ({ ready, of }) => turn === s.turn && progress(ready, of));
    clearTimeout(slow);
    if (turn !== s.turn || !r) return;
    document.body.classList.remove('asking');
    progress(0, 0);
    s.result = r;
    map.setInside(r.inside);
    map.ripple();
    bars();
    count();
    timing();
    remember(push);
    if (pin) {
      const p = await ask('find', { pin, near: boxOf(area.points) });
      if (turn !== s.turn) return;
      if (p) show(p);
      else say(`The link also points at parcel ${pin}, which is not in this area.`);
    }
  } catch (e) {
    clearTimeout(slow);
    if (turn !== s.turn) return;
    document.body.classList.remove('asking');
    progress(0, 0);
    if (e.code === 'network') {
      count();
      $('count').innerHTML = '';
      say('Part of the map did not load, so the parcels were not counted.', 'Try again', () => run(area, { fit: false, push }));
      return;
    }
    // the line cannot be used: show it as it is, and keep the last good answer within reach
    s.area = before.area;
    s.result = before.result;
    map.setInside(new Uint8Array(s.table.pin.length));
    map.setLoop({ points: area.points, bad: true, at: e.at });
    $('count').innerHTML = '';
    $('timing').textContent = '';
    marks();
    refuse(e);
  }
}

function refuse(e) {
  $('list').hidden = true;
  const why = {
    crosses: 'That line crosses itself, so it has no clear inside. The spot is circled.',
    small: 'That area is smaller than 1,000 square feet.',
    corners: 'An area needs at least three corners.',
  }[e.code] ?? 'That line could not be read as an area.';
  say(why, 'Draw it again', draw);
}

function count() {
  const { result: r, least, area } = s;
  $('least').textContent = `${least}%`;
  $('dial').value = least;
  $('dial').setAttribute('aria-valuetext', `at least ${least}%`);
  $('hit').textContent = least === 100 ? 'Fully covered' : `At least ${least}% covered`;
  $('scale').style.setProperty('--at', (least - 1) / 99);
  if (map) (map.least = Math.fround(least / 100)), map.ask();
  if (!r || !area) return;
  const hits = countAtLeast(r.shares, least / 100);
  $('count').innerHTML = `<b>${n(hits)}</b> <span>of ${n(r.parcels)} parcel${r.parcels === 1 ? '' : 's'}</span>`;
  if (!r.parcels) {
    $('count').innerHTML = '<b>0</b> <span>parcels here</span>';
    say(outside(area.points) ? 'The map only covers Mercer and Middlesex counties.' : 'Nothing in this area is a parcel. It may be water or a road.', `Back to ${areas[0].name}`, () => run(areas[0]));
  } else if (!r.shares.length) say('None of these parcels is in a mapped flood zone.');
  else if (!hits) {
    const most = r.shares[r.shares.length - 1], to = Math.max(1, Math.floor(most * 100));
    say(`None reaches ${least}%. The highest here is ${percent(most)}.`, `Set it to ${to}%`, () => set(to));
  } else say('');
  $('list').hidden = !hits;
  $('list').firstElementChild.textContent = hits === 1 ? 'List it' : hits > 100 ? 'List the 100 most covered' : `List all ${hits}`;
  if ($('list').open) list();
  if (s.picked) standing();
}

function set(least) {
  s.least = Math.min(100, Math.max(1, Math.round(least)));
  count();
  rememberSoon();
}

function bars() {
  const many = new Array(20).fill(0);
  for (const v of s.result.shares) many[Math.min(19, Math.floor(v * 20))]++;
  const top = Math.sqrt(Math.max(1, ...many));
  const all = many.map((v, i) => (v ? `<rect x="${i * 5 + 0.6}" width="3.8" y="${100 - Math.max(4, (Math.sqrt(v) / top) * 100)}" height="100"/>` : '')).join('');
  $('bars').setAttribute('viewBox', '0 0 100 100');
  $('bars').innerHTML = `<g class="under">${all}</g><g class="over">${all}</g>`;
}

function timing() {
  const { work, parcels } = s.result, ms = work.compute < 10 ? work.compute.toFixed(1) : n(work.compute);
  const taken = work.whole ? `${n(work.whole)} of the map's ${work.leaves} pieces were taken whole, ` : '';
  $('timing').textContent = `This answer took ${ms} ms in your browser. ${taken}${n(work.opened)} on your line ${work.opened === 1 ? 'was' : 'were'} opened, and ${n(work.exact)} of ${n(parcels)} parcels needed an exact look. The 103 seconds of the Spark run are another measurement: that job worked out every overlap in both counties.`;
}

const boxOf = (p) => [Math.min(...p.map((q) => q[0])), Math.min(...p.map((q) => q[1])), Math.max(...p.map((q) => q[0])), Math.max(...p.map((q) => q[1]))];

function outside(points) {
  const [x0, y0, x1, y1] = boxOf(points);
  return s.manifest.leaves.every(({ box: b }) => x1 < b[0] || x0 > b[2] || y1 < b[1] || y0 > b[3]);
}

/* ---------- areas ---------- */

function marks() {
  const box = $('areas'), own = s.area && !s.area.id ? [s.area] : [];
  box.replaceChildren(...[...own, ...areas].map((a) => {
    const b = document.createElement('button'), [x0, y0, x1, y1] = boxOf(a.points), wide = Math.max(x1 - x0, y1 - y0);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(a === s.area));
    const p = a.points.map(([x, y]) => `${(((x - (x0 + x1) / 2) / wide) * 20 + 12).toFixed(1)},${((-(y - (y0 + y1) / 2) / wide) * 20 + 12).toFixed(1)}`).join(' ');
    b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><polygon points="${p}"/></svg><span></span>`;
    b.lastChild.textContent = a.name;
    b.onclick = () => {
      if (a !== s.area || !s.result) return run(a);
      if (map.loop?.bad) restore();
      map.fit(boxOf(a.points));
    };
    return b;
  }));
  if (phone.matches) box.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
}

function draw() {
  if (document.body.classList.contains('asking')) s.turn++, document.body.classList.remove('asking'), progress(0, 0);
  close();
  say('');
  document.body.classList.add('drawing');
  $('pen').hidden = false;
  $('pen').firstElementChild.textContent = map.fine ? 'Draw a loop in one go, or click corner by corner.' : 'Draw a loop around an area with your finger.';
  $('draw').setAttribute('aria-pressed', 'true');
  map.setLoop(null);
  map.setInside(new Uint8Array(s.table.pin.length));
  map.startDrawing();
  if (map.view.k < 0.012) map.zoom(0.03 / map.view.k, undefined, undefined, true);
  layout();
}

function undraw(back) {
  document.body.classList.remove('drawing');
  $('pen').hidden = true;
  $('draw').setAttribute('aria-pressed', 'false');
  map.stopDrawing();
  layout();
  if (back) restore();
}

/** Back to the last area that had an answer */
function restore() {
  if (!s.result) return run(s.area ?? areas[0], { fit: !s.area, push: false });
  map.setLoop({ points: s.area.points });
  map.setInside(s.result.inside);
  bars();
  count();
  timing();
}

/* ---------- one parcel ---------- */

async function pick(x, y) {
  if (map.view.k < 0.02) return void map.zoom(4, ...map.toScreen(x, y), true);
  const turn = ++picks;
  try {
    const p = await ask('at', { x, y });
    if (turn !== picks) return;
    if (p) show(p, true);
    else close();
  } catch {
    say('That parcel did not load.', 'Try again', () => (say(''), pick(x, y)));
  }
}
let picks = 0;

function show(p, still) {
  s.picked = p;
  p.spot = spotIn(p);
  const town = s.manifest.towns[p.town], [, block, lot, unit] = p.pin.split('_');
  $('card').hidden = false;
  document.body.classList.add('picked');
  const h = $('card').querySelector('h2');
  h.textContent = lot ? `Block ${block}, Lot ${lot}${unit ? `, ${unit}` : ''}` : p.pin;
  $('where').textContent = `${town.name}, ${town.county} County`;

  const wet = p.covered > 0;
  $('share').innerHTML = `<b>${percent(p.share)}</b> <span>${wet ? 'in a mapped flood zone' : 'No mapped flood zone on this parcel'}</span>`;
  const lines = [];
  if (wet) {
    lines.push(p.share === 1 ? `All ${n(p.area)} square feet of it lie in a mapped flood zone.` : `Mapped flood zones cover ${small(p.covered)} of its ${n(p.area)} square feet.`);
    lines.push(['calc', `${small(p.covered)} ÷ ${n(p.area)} = ${percent(p.share)}`]);
    if (p.twice >= 1) lines.push(`${words(p.touching)} flood polygons reach it and overlap on ${n(p.twice)} square feet. That ground is counted once.`);
  } else lines.push(`It covers ${n(p.area)} square feet, all of them outside the mapped zones.`);
  if (p.stacked) lines.push(`${p.stacked === 1 ? 'Another record' : `${n(p.stacked)} other records`} in the tax map cover${p.stacked === 1 ? 's' : ''} the same spot. The smallest is shown.`);
  $('sum').replaceChildren(...lines.map((l) => {
    const q = document.createElement('p');
    if (Array.isArray(l)) (q.className = l[0]), (q.textContent = l[1]);
    else q.textContent = l;
    return q;
  }), Object.assign(document.createElement('p'), { id: 'standing' }));
  standing();

  const { sources } = s.manifest, rows = [
    ['Parcel number', p.pin], ['Property class', p.use ? `${p.use}${USES[p.use] ? `, ${USES[p.use]}` : ''}` : 'not given'],
    ['Acres', `${(p.area / 43560).toFixed(2)} measured${p.acres ? `, ${(+p.acres).toFixed(2)} in the tax record` : ''}`],
    ['Flood zone', wet ? p.zones.join(', ') : 'none'], ['Outline', sources.parcels.split(',')[0] + ', MOD-IV parcels'], ['Flood map', 'FEMA National Flood Hazard Layer'], ['Data version', s.version],
  ];
  $('source').innerHTML = rows.map(() => '<dt></dt><dd></dd>').join('');
  rows.forEach(([a, b], i) => {
    $('source').children[i * 2].textContent = a;
    $('source').children[i * 2 + 1].textContent = b;
  });
  layout();
  plate(p);
  map.picked = p;
  map.over = null;
  $('tip').hidden = true;
  map.reveal(p.box);
  map.ask();
  if (!still || phone.matches) h.focus({ preventScroll: true });
  $('card').scrollTop = 0;
  rememberSoon();
}

const small = (v) => (v < 10 ? v.toFixed(2) : n(v));
const words = (v) => ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six'][v] ?? n(v);

/** Is it part of the answer? */
function standing() {
  const p = s.picked, el = $('standing');
  if (!p || !el || !s.result) return;
  let here = p.flooded >= 0 && s.result.inside[p.flooded];
  if (p.flooded < 0) return void (el.textContent = '');
  el.textContent = !here ? 'It is outside your area.' : p.share >= s.least / 100 ? `It counts: at least ${s.least}%, in your area.` : `It is in your area, but below ${s.least}%.`;
}

/** A place on the parcel for the end of the leader line: the middle of its widest stretch at half height. */
function spotIn(p) {
  const y = (p.box[1] + p.box[3]) / 2 + 0.5, xs = [];
  for (const r of p.rings)
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2)
      if (r[i + 1] > y !== r[j + 1] > y) xs.push(((r[j] - r[i]) * (y - r[i + 1])) / (r[j + 1] - r[i + 1]) + r[i]);
  xs.sort((a, b) => a - b);
  let best = 0, x = (p.box[0] + p.box[2]) / 2;
  for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > best) (best = xs[i + 1] - xs[i]), (x = (xs[i] + xs[i + 1]) / 2);
  return [x, y];
}

/** The parcel on its own, with the ground around it, drawn to scale. */
function plate(p) {
  const c = $('plate'), r = Math.min(2, devicePixelRatio || 1), w = c.clientWidth, h = c.clientHeight, g = c.getContext('2d');
  c.width = w * r;
  c.height = h * r;
  g.scale(r, r);
  const [x0, y0, x1, y1] = p.box, k = Math.min((w - 44) / (x1 - x0 || 1), (h - 40) / (y1 - y0 || 1));
  const at = (x, y) => [w / 2 + (x - (x0 + x1) / 2) * k, h / 2 - 3 - (y - (y0 + y1) / 2) * k];
  const trace = (rings) => {
    g.beginPath();
    for (const ring of rings) {
      for (let i = 0; i < ring.length; i += 2) g[i ? 'lineTo' : 'moveTo'](...at(ring[i], ring[i + 1]));
      g.closePath();
    }
  };
  const waves = () => {
    for (let y = 3, row = 0; y < h; y += 5.5, row++) for (let x = row % 2 ? -14 : 0; x < w; x += 27) g.rect(x, y, 20, 0.9);
  };
  g.fillStyle = '#e9ebdd';
  g.fillRect(0, 0, w, h);
  g.fillStyle = '#c3d3cf';
  trace(p.flood.flat());
  g.fill('evenodd');
  g.save();
  g.clip('evenodd');
  g.beginPath();
  waves();
  g.fillStyle = '#6f9390';
  g.fill();
  g.restore();
  trace(p.near);
  g.strokeStyle = 'rgba(40,44,32,.22)';
  g.lineWidth = 0.8;
  g.stroke();
  trace(p.rings);
  g.save();
  g.clip('evenodd');
  g.fillStyle = '#d2ff00';
  g.fillRect(0, 0, w, h);
  trace(p.flood.flat());
  g.clip('evenodd');
  g.fillStyle = 'rgba(40,44,32,.34)';
  g.fillRect(0, 0, w, h);
  g.beginPath();
  waves();
  g.fillStyle = 'rgba(40,44,32,.5)';
  g.fill();
  g.restore();
  trace(p.rings);
  g.strokeStyle = '#282c20';
  g.lineWidth = 1.8;
  g.lineJoin = 'round';
  g.stroke();
  // scale
  const feet = nice((70 / k) / 10), long = feet * 10 * k;
  g.fillStyle = 'rgba(244,244,237,.9)';
  g.fillRect(0, h - 20, long + 60, 20);
  g.fillStyle = '#282c20';
  g.fillRect(9, h - 11, long, 3);
  g.font = '500 10.5px "Mona Sans", sans-serif';
  g.fillText(`${n(feet)} ft`, 9 + long + 6, h - 6);
  c.setAttribute('aria-label', `Outline of the parcel, ${percent(p.share)} of it shaded as flood zone`);
}

function nice(v) {
  const ten = 10 ** Math.floor(Math.log10(v)), f = v / ten;
  return (f >= 5 ? 5 : f >= 2 ? 2 : 1) * ten;
}

function close(quiet) {
  picks++;
  if (!s.picked) return;
  s.picked = null;
  if (map) (map.picked = null), map.ask();
  $('card').hidden = true;
  document.body.classList.remove('picked');
  layout();
  if (!quiet) rememberSoon();
}

/* ---------- the list ---------- */

function list() {
  const { table: t, result: r } = s, rows = [], least = s.least / 100;
  for (let i = 0; i < t.pin.length; i++) if (r.inside[i] && t.share[i] >= least) rows.push(i);
  rows.sort((a, b) => t.share[b] - t.share[a] || t.covered[b] - t.covered[a]);
  const many = new Set(rows.slice(0, 100).map((i) => t.town[i])).size > 1;
  $('list').querySelector('ol').replaceChildren(...rows.slice(0, 100).map((i) => {
    const li = document.createElement('li'), b = document.createElement('button'), [, block, lot] = t.pin[i].split('_');
    b.type = 'button';
    b.append(Object.assign(document.createElement('span'), { textContent: `Block ${block}, Lot ${lot ?? ''}${many ? `, ${s.manifest.towns[t.town[i]].name.replace(/ (Borough|Township|City)$/, '')}` : ''}` }), Object.assign(document.createElement('b'), { textContent: percent(t.share[i]) }));
    b.onclick = async () => show(await ask('parcel', { leaf: t.leaf[i], row: t.row[i] }));
    li.append(b);
    return li;
  }));
}

/* ---------- small instruments ---------- */

function layout() {
  if (!map) return;
  const sheet = $('sheet').getBoundingClientRect(), card = $('card').hidden ? null : $('card').getBoundingClientRect(), pen = $('pen').hidden ? null : $('pen').getBoundingClientRect();
  map.framed = !phone.matches;
  map.pad = phone.matches
    ? { left: 0, right: 0, top: 44, bottom: 22 + innerHeight - Math.min(...[sheet, card, pen].filter((b) => b?.height).map((b) => b.top)) }
    : { left: sheet.right, right: card ? innerWidth - card.left : 20, top: 20, bottom: 58 };
  document.body.style.setProperty('--sheet', `${phone.matches ? map.pad.bottom - 22 : 0}px`);
  map.card = $('card').hidden ? null : $('card');
  map.settle();
}

function instruments() {
  const k = map.view.k, feet = 110 / k, mile = feet > 5280, long = nice(mile ? feet / 5280 : feet);
  $('ruler').firstElementChild.style.width = `${long * (mile ? 5280 : 1) * k}px`;
  $('ruler').lastElementChild.textContent = mile ? `${long} mile${long === 1 ? '' : 's'}` : `${n(long)} ft`;
  locate();
}

let county;
function locate() {
  const c = $('locator'), w = c.clientWidth, h = c.clientHeight, r = Math.min(2, devicePixelRatio || 1), [hx, hy, ex, ey] = map.home;
  if (!w) return;
  const k = Math.min((w - 14) / (ex - hx), (h - 14) / (ey - hy)), at = (x, y) => [w / 2 + (x - (hx + ex) / 2) * k, h / 2 - (y - (hy + ey) / 2) * k];
  if (!county || county.width !== w * r) {
    county = document.createElement('canvas');
    county.width = w * r;
    county.height = h * r;
    const g = county.getContext('2d');
    g.scale(r, r);
    g.beginPath();
    for (const t of s.manifest.towns) for (const ring of t.rings ?? []) {
      for (let i = 0; i < ring.length; i += 2) g[i ? 'lineTo' : 'moveTo'](...at(ring[i], ring[i + 1]));
      g.closePath();
    }
    g.fillStyle = '#dfe2cf';
    g.fill();
    g.strokeStyle = 'rgba(40,44,32,.38)';
    g.lineWidth = 0.6;
    g.stroke();
  }
  if (c.width !== county.width) (c.width = county.width), (c.height = county.height);
  const g = c.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, c.width, c.height);
  g.drawImage(county, 0, 0);
  g.scale(r, r);
  const [x0, y0] = at(...map.toLand(map.pad.left, 0)), [x1, y1] = at(...map.toLand(map.width, map.height));
  const [a, b, d, e] = [Math.max(1, x0), Math.max(1, y0), Math.min(w - 1, x1), Math.min(h - 1, y1)];
  c.toMap = (px, py) => [(px - w / 2) / k + (hx + ex) / 2, (h / 2 - py) / k + (hy + ey) / 2];
  if (d <= a || e <= b || (d - a) * (e - b) > w * h * 0.8) return;
  g.lineWidth = 3.4;
  g.strokeStyle = '#282c20';
  g.strokeRect(a, b, d - a, e - b);
  g.lineWidth = 1.5;
  g.strokeStyle = '#d2ff00';
  g.strokeRect(a, b, d - a, e - b);
}

function hover(at) {
  if (at && map.framed && (at[0] < 20 || at[1] < 20 || at[0] > map.width - 20 || at[1] > map.height - 20)) at = null; // on the frame
  if (!at || !map.fine || map.view.k < map.detail || s.busyHover) {
    if (!at) (map.over = null), ($('tip').hidden = true), map.ask();
    s.nextHover = at;
    return;
  }
  s.busyHover = true;
  ask('at', { x: map.toLand(...at)[0], y: map.toLand(...at)[1] }).then((p) => {
    if (map.drawing) return;
    map.over = p;
    map.ask();
    $('lines').style.cursor = p ? 'pointer' : '';
    const tip = $('tip');
    tip.hidden = !p || p.pin === s.picked?.pin;
    if (p) {
      tip.textContent = p.share ? percent(p.share) : 'dry';
      tip.style.transform = `translate(${Math.min(at[0] + 16, innerWidth - 80)}px, ${Math.min(at[1] + 14, innerHeight - 48)}px)`;
    }
  }).catch(() => {}).finally(() => {
    s.busyHover = false;
    if (s.nextHover) {
      const next = s.nextHover;
      s.nextHover = null;
      hover(next);
    }
  });
}

/* ---------- start ---------- */

function wire() {
  $('dial').addEventListener('input', (e) => set(+e.target.value));
  $('draw').onclick = () => (document.body.classList.contains('drawing') ? undraw(true) : draw());
  $('pen').querySelector('button').onclick = () => undraw(true);
  $('close').onclick = () => close();
  $('copy').onclick = async () => {
    remember();
    const b = $('copy');
    try {
      await navigator.clipboard.writeText(location.href);
      b.textContent = 'Copied';
    } catch {
      prompt('Copy this link', location.href);
    }
    setTimeout(() => (b.textContent = 'Copy link'), 1600);
  };
  $('list').addEventListener('toggle', () => $('list').open && list());
  for (const d of [$('list'), $('how')]) d.addEventListener('toggle', () => d.open && d.scrollIntoView({ block: 'nearest', behavior: map.still ? 'auto' : 'smooth' }));
  for (const b of $('zoom').children) b.onclick = () => map.zoom(+b.dataset.by, undefined, undefined, true);
  $('locator').onclick = (e) => {
    const [x, y] = $('locator').toMap(e.offsetX, e.offsetY);
    map.fly({ x, y, k: map.view.k });
  };
  addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (map.drawing) undraw(true);
    else close();
  });
  addEventListener('popstate', () => visit());
  map.addEventListener('move', () => {
    instruments();
    if (map.over) (map.over = null), ($('tip').hidden = true);
  });
  map.addEventListener('hover', (e) => hover(e.detail));
  map.addEventListener('pick', (e) => pick(...e.detail.land));
  map.addEventListener('corner', () => ($('pen').firstElementChild.textContent = map.drawing.points.length < 3 ? 'Click the next corner.' : 'Click the first corner again to close the loop.'));
  map.addEventListener('drawn', (e) => {
    const { points, free, px } = e.detail;
    undraw(false);
    const line = free ? tidy(points, px) : points.map((p) => p.map(Math.round));
    run({ id: null, name: 'Your area', points: line }, { fit: false });
  });
  map.addEventListener('lost', () => say('The graphics card dropped the map.', 'Load it again', () => location.reload()));
  map.addEventListener('resize', () => (layout(), (county = null), s.area && map.fit(boxOf(s.area.points), { quick: true }), instruments(), s.picked && plate(s.picked)));
  new ResizeObserver(() => {
    const before = map.pad.bottom;
    layout();
    if (!s.manifest) return;
    // on a phone the sheet decides how much of the map can be seen
    if (phone.matches && s.area && !map.touched && !map.drawing && !s.picked && Math.abs(map.pad.bottom - before) > 6) map.fit(boxOf(s.area.points), { quick: true });
    instruments();
  }).observe($('sheet'));
}

/** What the address asks for, or the first area. */
async function visit({ quick = false } = {}) {
  let q = null, problem = null;
  try {
    q = readLink(location.hash);
  } catch (e) {
    if (!(e instanceof LinkError)) throw e;
    problem = e.message;
  }
  if (q && q.version !== s.version) return void (await open(q.version));
  if (q) {
    s.least = q.least;
    const points = toData(q.points), known = areas.find((a) => a.points.length === points.length && a.points.every((p, i) => p[0] === points[i][0] && p[1] === points[i][1]));
    count();
    return run(known ?? { id: null, name: 'Your area', points }, { quick, push: false, pin: q.pin });
  }
  await run(areas[0], { quick, push: false });
  if (problem) say({
    boundary: 'The boundary in this link is damaged, so it cannot be drawn. This is the first area instead.',
    threshold: 'The threshold in this link is not a number from 1 to 100. This is the first area instead.',
    version: 'This link does not say which version of the data it was made with. This is the first area instead.',
  }[problem]);
}

/** Loads one version of the data. Asked for one that is gone, it says so and offers the current one. */
async function open(version) {
  $('count').innerHTML = '<b>&hellip;</b> <span>loading the map</span>';
  let r;
  try {
    r = await ask('open', { version });
  } catch (e) {
    $('count').innerHTML = '';
    document.body.classList.remove('loading');
    say(e.code === 'network' ? 'The map data did not load.' : 'The map data could not be read.', 'Try again', () => (say(''), open(version)));
    return;
  }
  if (r.gone) {
    const q = readLink(location.hash);
    await open(r.known.current);
    if (!s.manifest) return;
    s.turn++;
    s.least = q.least;
    s.area = null;
    s.result = null;
    count();
    const points = toData(q.points);
    map.setInside(new Uint8Array(s.table.pin.length));
    map.setLoop({ points, bad: true });
    map.fit(boxOf(points), { quick: true });
    marks();
    $('count').innerHTML = '';
    $('list').hidden = true;
    say(`This link was made with data version ${q.version}, which is no longer published here. Its answer cannot be shown again. The dotted line is the area it asked about.`, `Ask the same of version ${s.version}`, () =>
      run({ id: null, name: 'Your area', points }, { fit: false }));
    return;
  }
  s.version = r.manifest.version;
  s.manifest = r.manifest;
  s.table = r.table;
  map.load(r);
  areas = presets.map((a) => ({ id: a.id, name: a.name, points: toData(a.feet.map(([x, y]) => [x * 10, y * 10])) }));
  if (r.manifest.parcels !== r.manifest.of || !areas.length) {
    // only a part of the map: offer what lies in it, and the whole of it
    const [x0, y0, x1, y1] = map.home;
    areas = areas.filter((a) => a.id !== 'all' && !outside(a.points)).concat({ id: 'all', name: 'Everything here', points: [[x0 - 5000, y0 - 5000], [x1 + 5000, y0 - 5000], [x1 + 5000, y1 + 5000], [x0 - 5000, y1 + 5000]] });
  }
  $('part').hidden = r.manifest.parcels === r.manifest.of;
  $('part').textContent = `${r.manifest.label}. This is a part of the data: ${n(r.manifest.parcels)} of ${n(r.manifest.of)} parcels.`;
  $('cover').textContent = `Data version ${s.version}: ${r.manifest.label}, ${n(r.manifest.parcels)}${r.manifest.parcels === r.manifest.of ? '' : ` of ${n(r.manifest.of)}`} parcels and ${n(r.manifest.floodPolygons)} flood polygons.`;
  document.body.classList.remove('loading');
  layout();
  if (version && readLinkSafe()?.version !== version) return;
  await visit({ quick: true });
}
const readLinkSafe = () => {
  try {
    return readLink(location.hash);
  } catch {
    return null;
  }
};

let presets = [];
try {
  map = new FieldMap($('lines'));
  map.getSheet = (leaf) => ask('mesh', { leaf });
  wire();
  count();
  [presets] = await Promise.all([fetch('areas.json').then((r) => r.json()).catch(() => []), document.fonts.load('600 12px "Mona Sans"').catch(() => {})]);
  await open(readLinkSafe()?.version);
} catch (e) {
  document.body.classList.remove('loading');
  if (e.code !== 'webgl') throw e;
  // nothing here works without the map, so no control is left standing
  document.body.classList.add('bare');
  $('count').innerHTML = '';
  say('This browser cannot draw the map, because WebGL2 is off or missing. Most current browsers on a phone or a computer can.');
}
window.lab = { map, state: s, ask };
