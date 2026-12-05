#!/bin/zsh
# plan5: N interleaved launches cached(FLAG=1) / today(FLAG=0), 5 s delay, RELOAD=0, default keep. Usage: plan5.sh <outdir> <clip.mp4> [N=5]
O=$1; export CLIP=$2; N=${3:-5}
cd "$(dirname "$0")/../.."
export ROOT=$PWD EXT_DIR=$PWD/dist RELOAD=0 DELAY=5 PLAY_S=0
for r in $(seq 1 $N); do for f in 1 0; do
  echo "== run $r flag $f load $(uptime | sed 's/.*averages: //')"
  FLAG=$f node spike/segmem/live7.mjs $O/f$f-r$r > $O/f$f-r$r.out 2>&1 || echo "run failed"
done; done
echo DONE
