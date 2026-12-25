# NJ Land Feasibility Pipeline

Code and data for the paper **"Design and Evaluation of a Cloud-Native Geospatial Data Pipeline for Automated Land-Feasibility Analysis"** by Surya Gopinath (Rutgers University, 2026).

**[See every parcel on a map](https://surya0901.github.io/nj-land-feasibility-pipeline/)** and watch the 103 second run again, ten times faster.

[![Every parcel in Mercer and Middlesex counties, coloured by town, the ones touching a flood zone in blue](docs/map.jpg)](https://surya0901.github.io/nj-land-feasibility-pipeline/)

**[Explore the map](https://surya0901.github.io/nj-land-feasibility-pipeline/explore/)** and ask it your own question: draw a line around any part of the two counties, choose how much of a parcel has to lie in a flood zone, and see which ones do. [How it works](#explore-the-map).

[![South River with a lime line around it, parcels at least 25% in a flood zone in dark olive, one of them opened](docs/explore/map.jpg)](https://surya0901.github.io/nj-land-feasibility-pipeline/explore/)

The repository has two parts, and two maps of their data:

1. **Batch spatial pipeline** (`src/spatial_job.py`). A PySpark job that validates 370,205 parcel polygons from Mercer and Middlesex counties, NJ, assigns each parcel to one of 564 municipalities with a broadcast STR-tree, and computes how much of each parcel lies inside a FEMA special flood hazard area using a grid-partitioned filter-and-refine join.
2. **Retrieval benchmark** (`src/retrieval_bench.py`). Compares fixed-size and structure-aware chunking of municipal zoning ordinances under BM25 and dense (WordLlama) retrieval, with and without a municipality filter.

## Key results

| Result | Value |
|---|---|
| Full pipeline, 370,205 parcels, 4 cores (Spark local mode) | 103 s |
| Runtime growth for 10x more data | 4.1x |
| Candidate pairs removed by the grid filter | 99.83% |
| Speedup on 4 cores (whole job / flood join) | 2.36x / 2.92x |
| Parcels in a FEMA special flood hazard area | 19,879 (matches an independent single-node check) |
| Fact queries with a self-contained answer in the top 5 (fixed 500 chars vs structure-aware) | 1.7% vs 98.3% |

## Setup

Requires Python 3.10+ and Java 11 or 17.

```bash
pip install -r requirements.txt
```

## Run the spatial pipeline

```bash
# 10% sample on 2 cores (about 30 s on a laptop)
python src/spatial_job.py --bundle data/parcels_flood_bundle.jsonl.gz \
  --muni data/nj_municipalities.jsonl.gz --fraction 0.1 --cores 2

# full dataset on 4 cores, writing the parcel feature table as Parquet
python src/spatial_job.py --bundle data/parcels_flood_bundle.jsonl.gz \
  --muni data/nj_municipalities.jsonl.gz --cores 4 --out out/parcel_features
```

The job prints one `RESULT` line with record counts, data-quality counts, candidate pairs, flooded parcels and per-stage timings.

Options: `--fraction` (sample size), `--cores` (Spark local threads), `--cell` (grid cell size in feet, default 5000), `--out` (Parquet output path), `--naive_check` (also report the all-pairs count).

## The replay

`docs/` is the map, one page without a framework. All 370,205 parcel outlines are in `parcels.bin.gz` (3.1 MB, corners stored as differences on a 3.5 foot grid), cut into triangles by a worker and drawn with WebGL2. Tap a parcel for its town, size and how much of it is in a flood hazard area.

The replay uses the stage timings of the third full run in `results/spatial_runs.jsonl`: 7.9 s reading, 15.3 s for towns, 70.6 s for flood zones, 8.3 s writing. The log does not say which grid cell finished when, so the order in which the cells light up is random.

```bash
pip install shapely numpy
python scripts/build_web_map.py     # writes docs/parcels.bin.gz and docs/map.json again
python -m http.server -d docs
```

`build_web_map.py` does both joins again with shapely on one machine, without Spark. It finds the same 19,879 flooded parcels and matches the same 370,175 parcels to a town.

## Explore the map

`docs/explore/` answers one question: **which parcels in this area have at least this much mapped flood overlap?** It covers all 370,205 parcels, needs no server and no build step, and is hosted like the rest of `docs/`.

```bash
python -m http.server -d docs            # then open http://localhost:8000/explore/
```

### What counts

- A parcel is in the area if it shares ground with it. Touching along an edge or in a corner is not enough.
- The share is the overlapped area divided by the area of the **whole** parcel, also of the part outside the line.
- Ground under two or more flood polygons counts **once**.
- Areas are measured in the plane of EPSG:3424 (NJ State Plane, US feet), the system both layers come in.
- Percentages are rounded down, so 24.96% is never shown as 25%.

### Preparing the data

```bash
pip install shapely numpy
python scripts/build_lab_data.py                                          # both counties, about 100 s on 2 cores
python scripts/build_lab_data.py --towns "TRENTON CITY,HAMILTON TWP"      # a part of them
```

A part goes through the same steps, and the page then says above the question how many of the 370,205 parcels it has.

1. `scripts/flood_overlap.py` builds every shape with its holes, cuts the flood polygons to each parcel, merges the pieces and measures them.
2. A k-d split divides the parcels into 256 pieces of about 1,450. Inside a piece they are sorted along a Hilbert curve.
3. Each piece is one file of 24 to 513 KB (15.2 MB for all). Outlines keep every corner at the 0.1 foot precision of the source. `flooded.bin.gz` (0.75 MB) holds the numbers of the 19,864 parcels with any overlap, plus light outlines for drawing.
4. The folder is named after a hash of the method and all files. Links carry that name. With `--keep`, older versions stay next to the new one and their links go on working. Without it, the page says that the version is gone and offers to ask the current one.

| Source | Used for |
|---|---|
| NJ Office of GIS, Parcels and MOD-IV Composite | outlines, parcel numbers, property class, tax acreage |
| FEMA National Flood Hazard Layer, special flood hazard areas (`SFHA_TF = T`) | flood zones A, AE, AH, AO and VE: a 1% chance of flooding in any year |
| NJ Office of GIS, Municipal Boundaries | town lines and names |

### Why the Spark numbers are not reused

The job in `src/spatial_job.py` adds up the overlap one flood polygon at a time and turns holes into solid ground. For counting parcels that touch a flood zone this hardly matters, for the share of a single parcel it can. `scripts/compare_with_spark.py` puts a full run of the job next to the lab, parcel by parcel ([results](results/overlap_comparison.json)):

| Parcels | Number | Off by more than 0.1 points | More than 10 points |
|---|---|---|---|
| Neither effect can reach them, some overlap | 17,329 | 0 | 0 |
| Ground under two or more flood polygons | 2,125 | 374 | 10 |
| Inside a hole of a flood polygon | 362 | 310 | 154 |
| The parcel itself has a hole | 184 | 134 | 5 |

So the two agree wherever they can be compared fairly (the largest gap is 0.015 points). The lab finds 19,864 parcels with an overlap instead of 19,879, because 15 lie completely in holes, and 12,532 with at least 25% instead of 12,573.

### How a question is answered

Everything happens in the browser, in a worker, so the page never waits for it.

- **The same test at three levels.** For a box around a piece, a branch of 16 parcels or a parcel: is it completely inside the line, completely outside, or on it? Inside is taken as a whole, outside is skipped, only what lies on the line is opened. For both counties 221 of the 256 pieces are never downloaded for counting.
- **Exact geometry on the line.** Positions are whole tenths of a foot, so the side of a line a corner lies on is computed without rounding. Two outlines that cross share ground, two that never meet are nested or apart, and outlines that only touch are compared piece by piece.
- **The threshold is a binary search** in the sorted shares of the area. On the map it is one number handed to the graphics card, which has the share of every parcel already.
- **A link is the question**: data version, threshold and every corner of the line, with a checksum. A damaged one is refused.

### Measured

`node tests/bench.mjs` on the full dataset (370,205 parcels, 5.6 million corners), Node 22 on 2 virtual cores of a 2.3 GHz Xeon with 8 GB. "First" starts empty and includes reading and unzipping from the local disk. "Again" is the median of 200 runs. "No index" puts the same test to every parcel.

| Question | Parcels in it | Pieces opened | Exact tests | First | Again | No index |
|---|---|---|---|---|---|---|
| A few blocks | 163 | 3 | 64 | 6.1 ms | 0.2 ms | 11 ms |
| South River preset, 1.2 square miles | 1,221 | 6 | 190 | 18 ms | 0.7 ms | 3.4 ms |
| Six miles around New Brunswick | 26,915 | 16, and 12 taken whole | 518 | 36 ms | 1.6 ms | 15 ms |
| Both counties | 370,205 | 35 of 256 | 8 | 103 ms | 2.9 ms | 327 ms |

In Chrome 158 on the same machine, without a graphics card and with the files served locally, the first answer stands 0.6 s after opening the page (median of 5, empty cache, 1.6 MB for the first view). Counting takes 0.8 ms for South River and 3 ms for both counties once the pieces are there. Over a real network the download decides. These numbers have nothing to do with the 103 seconds of the Spark run, which worked out every overlap and every town in both counties. Here the overlaps are prepared beforehand.

### Checks

```bash
python -m unittest discover -s tests      # the overlap, on plots whose answers are known by hand
node --test tests/*.test.mjs              # the engine, links and hand-drawn lines
pip install playwright && python tests/visit.py      # a whole visit in Chrome, desktop and phone, and the replay
```

- `tests/fixture_parcels.py` is a made-up village: no overlap, full, partial, only an edge, only a corner, flood polygons over each other, holes on either side, a parcel in two parts.
- `tests/fixtures/queries.json` holds 60 boundaries on the real map, from a garden to both counties, 19 of them running exactly along parcel lines. `scripts/check_queries.py` had GEOS answer them, which shares no code with the browser. All 60 agree, for the 48 smaller ones also parcel by parcel.

### Limits

- The flood layer in the bundle holds the 1% zones only. Dry here means outside those, not safe.
- A parcel shape is a line on a tax map, not a survey. Where several records share a spot, the smallest is shown.
- Flood shapes on the map are merged and, from far away, simplified. No number is computed from those.
- WebGL2 is required. Without it the page says so.

The lettering is [Mona Sans](https://github.com/github/mona-sans) (SIL Open Font License, in `docs/explore/`).

## Reproduce the paper's timing experiments

```bash
./run_experiments.sh
```

This runs the scalability experiment (10%, 25%, 50% and 100% of parcels on 4 cores) and the speedup experiment (25% sample on 1, 2 and 4 cores), three times each. Our own measurements are in `results/spatial_runs.jsonl`. Timings depend on hardware; ours came from a 4 vCPU, 3.9 GB Linux VM.

## Run the retrieval benchmark

```bash
python src/retrieval_bench.py ordinances.jsonl.gz results/retrieval.json
```

The input is a gzipped JSON Lines file with one zoning chapter per line:

```json
{"town": "Carteret", "chapter": "Chapter 160 Land Development", "text": "## § 160-1 Title\n..."}
```

Section headings must appear as `## § <number> <title>` lines. The ordinance text used in the paper (37 chapters from 26 New Jersey municipalities) came from the eCode360 municipal code library and is not redistributed here because of its terms of use. Each municipality's code can be viewed at https://ecode360.com/.

## Data

| File | Contents | Source |
|---|---|---|
| `data/parcels_flood_bundle.jsonl.gz` | 370,205 parcels (Mercer and Middlesex) and 7,225 FEMA flood hazard polygons | NJ Office of GIS, Parcels and MOD-IV Composite; FEMA National Flood Hazard Layer |
| `data/nj_municipalities.jsonl.gz` | 564 NJ municipal boundaries | NJ Office of GIS |

All geometry is in NJ State Plane (EPSG:3424, US feet). Each line of the bundle is `{"t": "parcel" | "flood", "a": {attributes}, "g": [rings]}`. Parcel attributes are the parcel ID, municipality, county, property class, acreage and assessed values. No owner information is included.

## Citation

```bibtex
@misc{gopinath2026landfeasibility,
  author = {Surya Gopinath},
  title  = {Design and Evaluation of a Cloud-Native Geospatial Data Pipeline for Automated Land-Feasibility Analysis},
  year   = {2026},
  note   = {Rutgers University}
}
```

## License

Code is released under the MIT License. Data files are derived from public New Jersey and FEMA datasets and remain subject to their original terms.

The map also contains [earcut](https://github.com/mapbox/earcut) (ISC) and the [Overpass](https://github.com/RedHatOfficial/Overpass) typeface (SIL Open Font License).
