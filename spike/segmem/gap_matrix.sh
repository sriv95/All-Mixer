#!/bin/zsh
# Interleaved live launches, bundled 153 vs CfT 159, Duality and default MDX. Usage: gap_matrix.sh <outdir> <clip.mp4> [n=5]
D=$1; CLIP=$2; N=${3:-5}; W=${0:A:h}; R=${W:h:h}; mkdir -p $D
B=~/Library/Caches/ms-playwright; X="Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
typeset -A EXE; EXE[159]="$B/chromium-1255/chrome-mac-arm64/$X"; EXE[153]="$B/chromium-1243/chrome-mac-arm64/$X"
for i in $(seq 1 $N); do
 O=(D153 D159 M153 M159); for k in 0 1 2 3; do c=${O[$(( (k+i-1)%4+1 ))]}
  m=${c[1]}; v=${c[2,4]}; [[ $m == D ]] && MD=duality || MD=mdx
  pkill -f am-segmem; echo "== $i $c"
  (cd $R && MODEL=$MD EXE="${EXE[$v]}" RELOAD=0 CLIP=$CLIP DELAY=3 PLAY_S=0 FLAG=0 node spike/segmem/live7.mjs $D/$c-$i > $D/$c-$i.out 2>&1); mv $D/$c-$i/prof-flag0.jsonl $D/$c-$i.jsonl 2>/dev/null
  echo "rc=$? recs=$(wc -l < $D/$c-$i.jsonl 2>/dev/null)"; grep -a "a step takes\|baseMs" $D/$c-$i.out | tail -1 | cut -c1-200
 done
done; echo ALLDONE
