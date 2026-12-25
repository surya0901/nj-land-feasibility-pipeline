// New Jersey State Plane (EPSG:3424) back to longitude and latitude, for the ticks on the edge of the map.
// Transverse Mercator on GRS 80, after Snyder, "Map Projections: A Working Manual", 1987, pages 60 to 64.
const a = 6378137, f = 1 / 298.257222101, e2 = f * (2 - f), ep = e2 / (1 - e2), k0 = 0.9999;
const rad = Math.PI / 180, lat0 = (38 + 50 / 60) * rad, lon0 = -74.5 * rad, east = 150000, metre = 1200 / 3937;
const arc = (p) =>
  a * ((1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256) * p - ((3 * e2) / 8 + (3 * e2 ** 2) / 32 + (45 * e2 ** 3) / 1024) * Math.sin(2 * p)
    + ((15 * e2 ** 2) / 256 + (45 * e2 ** 3) / 1024) * Math.sin(4 * p) - ((35 * e2 ** 3) / 3072) * Math.sin(6 * p));
const M0 = arc(lat0);

/** Feet -> [longitude, latitude] in degrees */
export function lonLat(xFeet, yFeet) {
  const x = xFeet * metre - east, M = M0 + (yFeet * metre) / k0;
  const mu = M / (a * (1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const p = mu + ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu) + ((21 * e1 ** 2) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu)
    + ((151 * e1 ** 3) / 96) * Math.sin(6 * mu) + ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
  const s = Math.sin(p), c = Math.cos(p), t = Math.tan(p), C = ep * c * c, T = t * t, w = 1 - e2 * s * s;
  const N = a / Math.sqrt(w), R = (a * (1 - e2)) / w ** 1.5, D = x / (N * k0);
  const lat = p - ((N * t) / R) * (D ** 2 / 2 - ((5 + 3 * T + 10 * C - 4 * C ** 2 - 9 * ep) * D ** 4) / 24 + ((61 + 90 * T + 298 * C + 45 * T ** 2 - 252 * ep - 3 * C ** 2) * D ** 6) / 720);
  const lon = lon0 + (D - ((1 + 2 * T + C) * D ** 3) / 6 + ((5 - 2 * C + 28 * T - 3 * C ** 2 + 8 * ep + 24 * T ** 2) * D ** 5) / 120) / c;
  return [lon / rad, lat / rad];
}

/** 40.4532 -> 40°27'11", without the parts that are nought for this spacing */
export function degrees(v, spacing) {
  const s = Math.round(Math.abs(v) * 3600), d = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return `${d}°${String(m).padStart(2, '0')}'${spacing < 1 / 60 ? `${String(r).padStart(2, '0')}"` : ''}`;
}
