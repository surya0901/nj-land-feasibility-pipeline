/**
 * A line drawn by hand -> corners of a boundary. A hand overshoots where the loop closes and shakes on the way, so the
 * loose ends are cut off where they cross and the line is thinned out to what can be seen (Douglas and Peucker).
 */
export function tidy(points, px, most = 120) {
  let line = closeWhereItCrosses(points.map(([x, y]) => [Math.round(x), Math.round(y)]));
  // a handful of pixels that end where they began are one corner
  if (line.length > 3 && Math.hypot(line[0][0] - line[line.length - 1][0], line[0][1] - line[line.length - 1][1]) < px * 3) line = line.slice(0, -1);
  let out = line;
  for (let slack = px * 1.6; slack < px * 60; slack *= 1.5) {
    out = thin(line, slack);
    if (out.length <= most) break;
  }
  return out;
}

function closeWhereItCrosses(p) {
  const n = p.length, early = Math.floor(n * 0.35), late = Math.ceil(n * 0.65);
  for (let i = 0; i < early; i++)
    for (let j = n - 2; j > late; j--) {
      const at = cross(p[i], p[i + 1], p[j], p[j + 1]);
      if (at) return [at, ...p.slice(i + 1, j + 1)];
    }
  return p;
}

function cross(a, b, c, d) {
  const down = (b[0] - a[0]) * (d[1] - c[1]) - (b[1] - a[1]) * (d[0] - c[0]);
  if (!down) return null;
  const t = ((c[0] - a[0]) * (d[1] - c[1]) - (c[1] - a[1]) * (d[0] - c[0])) / down;
  const u = ((c[0] - a[0]) * (b[1] - a[1]) - (c[1] - a[1]) * (b[0] - a[0])) / down;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? [Math.round(a[0] + t * (b[0] - a[0])), Math.round(a[1] + t * (b[1] - a[1]))] : null;
}

function thin(p, slack) {
  if (p.length < 4) return p;
  // the loop is opened at its first corner and the corner farthest from it
  let far = 0;
  p.forEach((q, i) => Math.hypot(q[0] - p[0][0], q[1] - p[0][1]) > Math.hypot(p[far][0] - p[0][0], p[far][1] - p[0][1]) && (far = i));
  const keep = new Set([0, far]);
  const ring = [...p, p[0]];
  const cut = (a, b) => {
    let most = slack, at = -1;
    const [ax, ay] = ring[a], [bx, by] = ring[b], long = Math.hypot(bx - ax, by - ay) || 1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs((bx - ax) * (ring[i][1] - ay) - (by - ay) * (ring[i][0] - ax)) / long;
      if (d > most) (most = d), (at = i);
    }
    if (at < 0) return;
    keep.add(at);
    cut(a, at);
    cut(at, b);
  };
  cut(0, far);
  cut(far, p.length);
  return [...keep].filter((i) => i < p.length).sort((a, b) => a - b).map((i) => p[i]);
}
