#!/usr/bin/env bash
# Full segment-memory spike on mps: eval A-D (49 songs, resumable), bench, parity, then RESULTS.md. Stops on first failure.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; cd "$ROOT"
R=spike/segmem/results; PY=.venv/bin/python; mkdir -p $R
for m in A B C D; do echo "== eval $m $(date)"; $PY -I spike/segmem/eval_segmem.py --mode $m --device mps --out $R/$m.json; done
echo "== bench $(date)"; $PY -I spike/segmem/bench.py --device mps --out $R/bench.json
echo "== parity $(date)"; $PY -I spike/segmem/parity.py --device mps --out $R/parity.json
echo "== summarize $(date)"; $PY -I spike/segmem/summarize.py
echo "== done $(date)"
