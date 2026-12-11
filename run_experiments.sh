#!/usr/bin/env bash
# Reproduces the scalability and multicore speedup experiments (paper Tables IV and V).
# Each configuration runs 3 times. Results are appended to results/my_runs.jsonl.
set -euo pipefail
B=data/parcels_flood_bundle.jsonl.gz
M=data/nj_municipalities.jsonl.gz
OUT=results/my_runs.jsonl
for rep in 1 2 3; do
  for f in 0.1 0.25 0.5 1.0; do
    python src/spatial_job.py --bundle $B --muni $M --fraction $f --cores 4 | grep '^RESULT' | sed "s/^RESULT /{\"exp\":\"scale\",\"rep\":$rep,\"r\":/; s/\$/}/" >> $OUT
  done
  for c in 1 2 4; do
    python src/spatial_job.py --bundle $B --muni $M --fraction 0.25 --cores $c | grep '^RESULT' | sed "s/^RESULT /{\"exp\":\"cores\",\"rep\":$rep,\"r\":/; s/\$/}/" >> $OUT
  done
done
