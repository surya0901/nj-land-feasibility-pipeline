# NJ Land Feasibility Pipeline

Code and data for the paper **"Design and Evaluation of a Cloud-Native Geospatial Data Pipeline for Automated Land-Feasibility Analysis"** by Surya Gopinath (Rutgers University, 2026).

**[See every parcel on a map](https://surya0901.github.io/nj-land-feasibility-pipeline/)** and watch the 103 second run again, ten times faster.

[![Every parcel in Mercer and Middlesex counties, coloured by town, the ones touching a flood zone in blue](docs/map.jpg)](https://surya0901.github.io/nj-land-feasibility-pipeline/)

The repository has two parts:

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

## The map

`docs/` is the map, one page without a framework. All 370,205 parcel outlines are in `parcels.bin.gz` (3.1 MB, corners stored as differences on a 3.5 foot grid), cut into triangles by a worker and drawn with WebGL2. Tap a parcel for its town, size and how much of it is in a flood hazard area.

The replay uses the stage timings of the third full run in `results/spatial_runs.jsonl`: 7.9 s reading, 15.3 s for towns, 70.6 s for flood zones, 8.3 s writing. The log does not say which grid cell finished when, so the order in which the cells light up is random.

```bash
pip install shapely numpy
python scripts/build_web_map.py     # writes docs/parcels.bin.gz and docs/map.json again
python -m http.server -d docs
```

`build_web_map.py` does both joins again with shapely on one machine, without Spark. It finds the same 19,879 flooded parcels and matches the same 370,175 parcels to a town.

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
