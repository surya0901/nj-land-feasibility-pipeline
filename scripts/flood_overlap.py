"""How much of a parcel lies in a mapped flood zone, with every bit of ground counted once.

The method, which the map's inspector repeats in plain words:

1. A parcel or flood zone is drawn by one or more rings. A point belongs to the shape if it lies inside an odd
   number of them, so a ring inside another one is a hole.
2. Each flood polygon is cut to the parcel. Pieces are merged before they are measured, so ground under two flood
   polygons counts once.
3. The share is the merged area divided by the area of the whole parcel, in the plane of EPSG:3424 (New Jersey
   State Plane, US survey feet), the system both layers come in.

`src/spatial_job.py` (the Spark job from the paper) differs in both steps: it adds the pieces up one flood polygon at
a time, and it fills holes in. `scripts/compare_with_spark.py` measures how much that matters.
"""
from functools import reduce

import numpy as np
import shapely
from shapely.geometry import Polygon

# Bump this when a change to the method changes a result. It is part of the dataset version.
METHOD = 'even-odd rings, merged flood pieces, EPSG:3424 plane, 1'


def shape_of(rings):
    """Rings from the bundle -> a valid polygon with its holes, or None."""
    shells = [Polygon(r) for r in rings or [] if len(r) >= 4]
    if not shells:
        return None
    shells = [s if s.is_valid else shapely.make_valid(s) for s in shells]
    whole = reduce(lambda a, b: a.symmetric_difference(b), shells)
    return only_area(whole)


def only_area(shape):
    """Drops the points and lines that a repair or a cut can leave behind."""
    if shape.is_empty:
        return None
    if shape.geom_type in ('Polygon', 'MultiPolygon'):
        return shape
    flat = [p for p in shapely.get_parts(shape) if p.geom_type in ('Polygon', 'MultiPolygon') and p.area > 0]
    return shapely.union_all(flat) if flat else None


def overlaps(parcels, floods):
    """Overlap of every parcel with the flood layer.

    Returns a dict of arrays, one row per parcel:
      area      area of the whole parcel, square feet
      covered   area inside at least one flood polygon
      summed    the same without merging, so ground under two flood polygons counts twice
      touching  how many flood polygons cover a part of it
    and `pairs`, the (parcel, flood polygon) pairs that share ground.
    """
    parcels = np.asarray(parcels, dtype=object)
    floods = np.asarray(floods, dtype=object)
    area = shapely.area(parcels)
    who, zone = shapely.STRtree(floods).query(parcels, predicate='intersects')
    pieces = shapely.intersection(parcels[who], floods[zone])
    size = shapely.area(pieces)
    # touching along an edge or in a corner gives a line or a point: no ground in common
    keep = size > 0
    who, zone, pieces, size = who[keep], zone[keep], pieces[keep], size[keep]

    n = len(parcels)
    summed = np.bincount(who, size, n)
    touching = np.bincount(who, minlength=n)
    covered = summed.copy()
    order = np.argsort(who, kind='stable')
    starts = np.searchsorted(who[order], np.arange(n + 1))
    for i in np.flatnonzero(touching > 1):
        covered[i] = shapely.union_all(pieces[order[starts[i]:starts[i + 1]]]).area
    # rounding in the cuts can put a fully covered parcel a hair over or under its own area
    whole = covered > area * (1 - 1e-9)
    covered[whole] = area[whole]
    return {'area': area, 'covered': covered, 'summed': summed, 'touching': touching,
            'pairs': np.column_stack([who, zone])}
