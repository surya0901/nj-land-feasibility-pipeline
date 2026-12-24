"""Packs the parcels into docs/parcels.bin.gz for the map at https://surya0901.github.io/nj-land-feasibility-pipeline/.

It repeats the two joins of src/spatial_job.py on one machine with shapely, without Spark, so it also
checks the pipeline: the number of parcels that touch a flood hazard area has to come out the same.

    pip install shapely numpy && python scripts/build_web_map.py
"""
import gzip, json, math, struct
from pathlib import Path
import numpy as np
import shapely
from shapely.geometry import Polygon, MultiPolygon

ROOT = Path(__file__).resolve().parents[1]
STEP = 3.5  # feet per unit. A lot in Edison is about 50 feet wide.


def shape(rings):
    parts = [Polygon(r) for r in rings or [] if len(r) >= 4]
    if not parts:
        return None
    g = parts[0] if len(parts) == 1 else MultiPolygon(parts).buffer(0)
    if not g.is_valid:
        g = g.buffer(0)
    return None if g.is_empty else g


parcels, floods = [], []
with gzip.open(ROOT / "data/parcels_flood_bundle.jsonl.gz", "rt") as f:
    for line in f:
        o = json.loads(line)
        g = shape(o["g"])
        if g is not None:
            (parcels if o["t"] == "parcel" else floods).append(g)
towns = []
with gzip.open(ROOT / "data/nj_municipalities.jsonl.gz", "rt") as f:
    for line in f:
        a, rings = json.loads(line)
        g = shape(rings)
        if g is not None:
            towns.append((a["MUN_LABEL"], a["COUNTY"], g))
parcels = np.array(parcels, dtype=object)
print(len(parcels), "parcels", len(floods), "flood areas", len(towns), "towns")

# Which town is it in? The same test as the pipeline: a point inside the parcel, against every town.
inside = shapely.point_on_surface(parcels)
tree = shapely.STRtree([t[2] for t in towns])
who, where = tree.query(inside, predicate="within")
town = np.full(len(parcels), -1)
town[who] = where

# How much of it can flood?
tree = shapely.STRtree(floods)
a, b = tree.query(parcels, predicate="intersects")
wet = np.zeros(len(parcels))
np.add.at(wet, a, shapely.area(shapely.intersection(parcels[a], np.array(floods, dtype=object)[b])))
flooded = np.zeros(len(parcels), bool)
flooded[a] = True
share = np.clip(wet / np.maximum(shapely.area(parcels), 1), 0, 1)
print(flooded.sum(), "parcels touch a flood hazard area,", (town >= 0).sum(), "have a town")

used = sorted({t for t in town if t >= 0}, key=lambda t: -np.count_nonzero(town == t))
print(len(used), "towns:", [(towns[t][0], int(np.count_nonzero(town == t))) for t in used][:45])
index = {t: i for i, t in enumerate(used)}

# Neighbouring towns get different colours.
near = {i: set() for i in range(len(used))}
for i, t in enumerate(used):
    for j, u in enumerate(used):
        if i < j and towns[t][2].distance(towns[u][2]) < 300:
            near[i].add(j), near[j].add(i)
colour = {}
for i in sorted(near, key=lambda i: -len(near[i])):
    taken = {colour.get(j) for j in near[i]}
    counts = [sum(1 for c in colour.values() if c == k) for k in range(6)]
    colour[i] = min((k for k in range(6) if k not in taken), key=lambda k: counts[k])

bounds = shapely.total_bounds(parcels)
x0, y0 = math.floor(bounds[0]), math.floor(bounds[1])
size = [math.ceil((bounds[2] - x0) / STEP), math.ceil((bounds[3] - y0) / STEP)]
assert max(size) < 65536, size

# Biggest piece of each parcel, with the corners that matter at this scale, in reading order of 5,000 foot cells.
centre = shapely.get_coordinates(inside)
order = np.lexsort((centre[:, 0], centre[:, 1] // 1000, centre[:, 0] // 5000, centre[:, 1] // 5000))
slim = shapely.simplify(parcels, 7, preserve_topology=False)
head, body = bytearray(), bytearray()
corners = kept = 0
px = py = 0
for i in order:
    g = slim[i]
    if g.is_empty:
        g = parcels[i]
    if g.geom_type != "Polygon":
        g = max((p for p in g.geoms if p.geom_type == "Polygon"), key=lambda p: p.area)
    ring = np.round((np.asarray(g.exterior.coords)[:-1] - (x0, y0)) / STEP).astype(int)
    ring = ring[np.any(ring != np.roll(ring, 1, axis=0), axis=1)]
    if len(ring) < 3:
        cx, cy = np.round((centre[i] - (x0, y0)) / STEP).astype(int)
        ring = np.array([[cx, cy], [cx + 1, cy], [cx + 1, cy + 1], [cx, cy + 1]])
    if len(ring) > 250:
        ring = ring[:: len(ring) // 250 + 1]
    t = index.get(town[i], 255)
    # corners, town, and the share that can flood (0 is dry, 1 is touched, 255 is all of it)
    head += bytes((len(ring), t, 0 if not flooded[i] else max(1, round(share[i] * 255))))
    for x, y in ring:
        # Steps from the last corner. They wrap around at 65,536, and wrap back when they are added up.
        body += struct.pack("<HH", int(x - px) & 0xFFFF, int(y - py) & 0xFFFF)
        px, py = x, y
    corners += len(ring)
    kept += 1
print(kept, "parcels kept,", corners, "corners")

# Low bytes and high bytes apart, which gzip likes a lot more.
raw = np.frombuffer(bytes(body), np.uint8).reshape(-1, 4)
data = bytes(head) + raw.T.tobytes()
(ROOT / "docs/parcels.bin.gz").write_bytes(gzip.compress(data, 9))
label = [shapely.point_on_surface(towns[t][2].intersection(shapely.box(*bounds))) for t in used]
json.dump(
    {
        "parcels": kept, "corners": corners, "step": STEP, "size": size, "flooded": int(flooded.sum()),
        "towns": [
            {"name": towns[t][0], "county": towns[t][1].title(), "colour": colour[i], "parcels": int(np.count_nonzero(town == t)),
             "at": [round((label[i].x - x0) / STEP), round((label[i].y - y0) / STEP)], "area": round(towns[t][2].area / 27878400, 1)}
            for i, t in enumerate(used)
        ],
    },
    open(ROOT / "docs/map.json", "w"), separators=(",", ":"),
)
print((ROOT / "docs/parcels.bin.gz").stat().st_size // 1024, "KB")
