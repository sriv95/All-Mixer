#!/bin/zsh
# s7c: Duality (flag 0) warm-up model_run, video playing vs paused, alternating, N runs each (6 timed steps per run). Usage: run7c.sh <outdir> <clip.mp4> [N]
O=$1; export CLIP=$2; N=${3:-3}
cd /Users/sriv/Space/worktrees/All-Mixer/segment-memory-proto
for r in $(seq 1 $N); do for p in 0 1; do
  echo "== run $r pause $p load $(uptime | sed 's/.*averages: //')"
  FLAG=0 DELAY=3 PLAY_S=0 PAUSE=$p node spike/segmem/live7.mjs $O/p$p-r$r > $O/p$p-r$r.out 2>&1 || echo "run failed"
done; done
python3 - $O <<'EOF'
import json,glob,sys,statistics as st
for p in '01':
    R=[]
    for f in sorted(glob.glob(f'{sys.argv[1]}/p{p}-r*/prof-flag0.jsonl')):
        R+= [json.loads(l) for l in open(f) if l.strip()][2:8]
    m=[r['model_run'] for r in R]
    print('paused' if p=='1' else 'playing', 'n',len(m),'model_run median',round(st.median(m),1),'max',round(max(m),1),'step median',round(st.median(r['step'] for r in R),1))
EOF
echo DONE
