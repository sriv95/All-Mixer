#!/bin/zsh
# s7a: warm-up baseMs + plan decision, Duality flag 0/1 x delay 3/4 s. Usage: run7a.sh <outdir> <clip.mp4> [PLAY_S]
O=$1; export CLIP=$2; export PLAY_S=${3:-10}
W=/Users/sriv/Space/worktrees/All-Mixer/segment-memory-proto
cd $W
for d in 3 4; do for f in 0 1; do
  echo "== delay $d flag $f load $(uptime | sed 's/.*averages: //')"
  FLAG=$f DELAY=$d node spike/segmem/live7.mjs $O/f$f-d$d > $O/f$f-d$d.out 2>&1 || echo "run failed"
  grep -E "chunk .* frames|popup|LEAKS" $O/f$f-d$d.out | cut -c1-330
  python3 -c "
import json,sys,statistics as st
r=[json.loads(l) for l in open('$O/f$f-d$d/prof-flag$f.jsonl') if l.strip()][2:8]
s=sorted(x['step'] for x in r); print('timed steps',[round(x) for x in s],'p90~',round(s[-2]))"
done; done
echo DONE
