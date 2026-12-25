/**
 * The question as a link: #v=<data version>&t=<threshold>&b=<boundary>&p=<parcel>
 *
 * The boundary is kept corner by corner, in tenths of a foot of the state plane, so what comes out is exactly what
 * went in. A preset is written the same way and stays what it was, even if the preset is redrawn one day.
 */

export class LinkError extends Error {}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** [[x, y], ...] whole numbers -> text. Five bits a letter, the sixth says that more follow. */
export function writeLoop(points) {
  let out = '', x = 0, y = 0;
  const put = (v) => {
    let z = v < 0 ? -v * 2 - 1 : v * 2;
    do {
      const more = z >= 32;
      out += LETTERS[(z % 32) + (more ? 32 : 0)];
      z = Math.floor(z / 32);
    } while (z > 0);
  };
  for (const [px, py] of points) {
    put(px - x);
    put(py - y);
    [x, y] = [px, py];
  }
  // two letters to notice a link that was cut off or mistyped
  return out + check(out);
}

export function readLoop(text) {
  const body = text.slice(0, -2);
  if (body.length < 6 || check(body) !== text.slice(-2)) throw new LinkError('boundary');
  const all = [];
  let z = 0, scale = 1;
  for (const c of body) {
    const v = LETTERS.indexOf(c);
    if (v < 0) throw new LinkError('boundary');
    z += (v % 32) * scale;
    if (v >= 32) scale *= 32;
    else {
      all.push(z % 2 ? -(z + 1) / 2 : z / 2);
      z = 0;
      scale = 1;
    }
  }
  if (scale !== 1 || all.length % 2 || all.length < 6) throw new LinkError('boundary');
  const points = [];
  let x = 0, y = 0;
  for (let i = 0; i < all.length; i += 2) points.push([(x += all[i]), (y += all[i + 1])]);
  return points;
}

function check(text) {
  let h = 7;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 4093;
  return LETTERS[h % 64] + LETTERS[Math.floor(h / 64)];
}

export function writeLink({ version, least, points, pin }) {
  return `#v=${version}&t=${least}&b=${writeLoop(points)}${pin ? `&p=${encodeURIComponent(pin)}` : ''}`;
}

/** @returns {null | {version: string, least: number, points: [number, number][], pin: string|null}} null if there is nothing in it */
export function readLink(hash) {
  const q = new URLSearchParams(hash.replace(/^#/, ''));
  if (!q.has('b') && !q.has('v') && !q.has('t')) return null;
  const least = Number(q.get('t'));
  if (!/^[0-9a-f]{8}$/.test(q.get('v') ?? '')) throw new LinkError('version');
  if (!Number.isInteger(least) || least < 1 || least > 100) throw new LinkError('threshold');
  return { version: q.get('v'), least, points: readLoop(q.get('b') ?? ''), pin: q.get('p') };
}
