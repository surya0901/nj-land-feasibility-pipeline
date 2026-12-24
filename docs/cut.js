// Runs in a worker: unpacks the file and cuts every parcel into triangles.
import earcut from "./earcut.js";

onmessage = async ({ data: { url, parcels, corners, cells, size } }) => {
  const reply = await fetch(url);
  const file = new Uint8Array(await new Response(reply.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  const head = file.subarray(0, parcels * 3);
  const body = file.subarray(parcels * 3);

  const place = new Uint16Array(corners * 4); // corner x, y, then the middle of its parcel
  const kind = new Uint8Array(corners * 4); // town, share that floods, its cell's turn, its own turn
  const first = new Uint32Array(parcels + 1);
  const cut = new Uint32Array((corners - 2 * parcels) * 3);
  let [at, used, x, y] = [0, 0, 0, 0];
  for (let p = 0; p < parcels; p++) {
    const n = head[p * 3];
    first[p] = at;
    let [mx, my] = [0, 0];
    const flat = [];
    for (let i = at; i < at + n; i++) {
      x = (x + body[i] + (body[corners + i] << 8)) & 0xffff;
      y = (y + body[corners * 2 + i] + (body[corners * 3 + i] << 8)) & 0xffff;
      place[i * 4] = x;
      place[i * 4 + 1] = y;
      flat.push(x, y);
      mx += x / n;
      my += y / n;
    }
    // The join works through the map in cells of 5,000 feet. Which cell finishes when was not recorded, so it is drawn at random.
    const cell = Math.floor(mx / cells) + Math.floor(my / cells) * 64;
    const turn = (Math.imul(cell + 7, 2654435761) >>> 24) & 255;
    const own = (Math.imul(p + 1, 2246822519) >>> 24) & 255;
    for (let i = at; i < at + n; i++) {
      place[i * 4 + 2] = mx;
      place[i * 4 + 3] = my;
      kind[i * 4] = head[p * 3 + 1];
      kind[i * 4 + 1] = head[p * 3 + 2];
      kind[i * 4 + 2] = turn;
      kind[i * 4 + 3] = own;
    }
    if (n === 3) {
      cut[used++] = at;
      cut[used++] = at + 1;
      cut[used++] = at + 2;
    } else for (const k of earcut(flat)) cut[used++] = at + k;
    at += n;
  }
  first[parcels] = at;
  const slim = cut.slice(0, used);
  postMessage({ place, kind, first, cut: slim }, [place.buffer, kind.buffer, first.buffer, slim.buffer]);
};
