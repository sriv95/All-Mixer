#!/bin/zsh
# A/B warm-up driver: interleaved A (shipped hf/v2) and B (segmem r1 file, empty cache), delays 3 s and 5 s,
# 5 launches per cell, warm-up only (PLAY_S=0, muted). Waits for load < 2.0 before each launch.
# Usage: spike/segmem/ab_warmup.sh <out-dir> <clip>   (run from anywhere; needs dist/ built and live8.mjs's env)
# Then:  python3 spike/segmem/ab_warmup_sum.py <out-dir>
O=$1; export CLIP=$2; mkdir -p $O
cd "$(dirname "$0")/../.." || exit 1
export ROOT=$PWD EXT_DIR=$PWD/dist RELOAD=0 PLAY_S=0 READY_BREAK=1
for D in 3 5; do for r in 1 2 3 4 5; do for f in 0 1; do
  id=D${D}-R${r}-$([[ $f == 0 ]] && echo A || echo B)
  for i in $(seq 1 60); do l=$(uptime | sed 's/.*averages: //' | awk '{gsub(",","",$1); print $1}'); (( l < 2.0 )) && break; sleep 10; done
  echo "== $id load $(uptime | sed 's/.*averages: //')"
  FLAG=$f SEGMEMEMPTY=$f DELAY=$D node spike/segmem/live8.mjs $O/$id > $O/$id.out 2>&1 || echo "$id failed"
  grep -h "READY" $O/$id.out | cut -c1-400
done; done; done
echo DONE
