#!/bin/zsh
# Interleaved bench+live per binary. Usage: gap_bins.sh <outdir> <clip.mp4> [n=2]. Binaries: CfT 159 (new) and bundled 153, from ~/Library/Caches/ms-playwright.
D=$1; CLIP=$2; N=${3:-2}; W=${0:A:h}; R=${W:h:h}; mkdir -p $D
B=~/Library/Caches/ms-playwright; X="Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
typeset -A EXE; EXE[159]="$B/chromium-1255/chrome-mac-arm64/$X"; EXE[153]="$B/chromium-1243/chrome-mac-arm64/$X"
for i in $(seq 1 $N); do for v in 159 153; do
  pkill -f am-segmem
  echo "== $i bench $v"; (cd $R && LAUNCH="{\"executablePath\":\"${EXE[$v]}\"}" node spike/segmem/bench_gap.mjs $D/bench${v}_$i.json 36 2>&1 | tail -1); python3 -I $W/gap_sum.py bench $D/bench${v}_$i.json
  pkill -f am-segmem
  echo "== $i live $v"; (cd $R && EXE="${EXE[$v]}" RELOAD=0 CLIP=$CLIP DELAY=3 PLAY_S=0 FLAG=0 node spike/segmem/live7.mjs $D/live${v}_$i > $D/live${v}_$i.out 2>&1); mv $D/live${v}_$i/prof-flag0.jsonl $D/live${v}_$i.jsonl 2>/dev/null; python3 -I $W/gap_sum.py live $D/live${v}_$i.jsonl; grep -a "baseMs\|a step takes" $D/live${v}_$i.out | tail -2 | cut -c1-250
done; done; echo ALLDONE
