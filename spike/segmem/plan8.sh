#!/bin/zsh
# plan8: N interleaved launches cached(FLAG=1) / today(FLAG=0), 5 s delay, RELOAD=0, default keep, live8.mjs (counts misses + audio underruns).
# Logs 1-min load and top CPU users before each run (to <outdir>/load.log). Usage: [PLAY_S=160] plan8.sh <outdir> <clip.mp4> [N=2]
O=$1; export CLIP=$2; N=${3:-2}
mkdir -p $O
cd "$(dirname "$0")/../.."
export ROOT=$PWD EXT_DIR=$PWD/dist RELOAD=0 DELAY=5 PLAY_S=${PLAY_S:-160}
for r in $(seq 1 $N); do for f in 1 0; do
  { echo "== run $r flag $f load $(uptime | sed 's/.*averages: //')"; ps -Ao pcpu,comm -r | sed -n 2,6p; } | tee -a $O/load.log
  FLAG=$f node spike/segmem/live8.mjs $O/f$f-r$r > $O/f$f-r$r.out 2>&1 || echo "run failed"
done; done
echo DONE
