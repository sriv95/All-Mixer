#!/bin/zsh
# Interleaved launches: bench, live, bench, live ... Usage: gap_runall.sh <outdir> <clip.mp4> [n=5]. Needs dist/ built with the prof spans, DELAY 3 s, Duality installed from models-out/hf.
D=$1; CLIP=$2; N=${3:-5}; W=${0:A:h}; R=${W:h:h}
mkdir -p $D
for i in $(seq 1 $N); do
  echo "== launch $i bench"; (cd $R && node spike/segmem/bench_gap.mjs $D/bench$i.json 36 2>&1 | tail -2); python3 -I $W/gap_sum.py bench $D/bench$i.json
  echo "== launch $i live"; (cd $R && RELOAD=0 CLIP=$CLIP DELAY=3 PLAY_S=0 FLAG=0 node spike/segmem/live7.mjs $D/live$i > $D/live$i.out 2>&1); mv $D/live$i/prof-flag0.jsonl $D/live$i.jsonl 2>/dev/null; python3 -I $W/gap_sum.py live $D/live$i.jsonl
done
echo ALLDONE
