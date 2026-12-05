#!/bin/zsh
# seq10: 10 interleaved launches (cached FLAG=1, today FLAG=0, x5), 5 s delay, RELOAD=0, real audio output (MUTE=0), live8.mjs.
# Before each launch waits until 1-min load < 2 (max WAIT_TRIES x 10 s, else aborts) and records the load. Per-launch JSON: <outdir>/L<NN>-f<flag>.json (summarized by seq10_sum.mjs).
# Usage: [PLAY_S=160] seq10.sh <outdir> <clip.mp4> [N=5]
O=$1; export CLIP=$2; N=${3:-5}
mkdir -p $O
cd "$(dirname "$0")/../.."
export ROOT=$PWD EXT_DIR=$PWD/dist RELOAD=0 DELAY=5 PLAY_S=${PLAY_S:-160} MUTE=0 SKIP_IF_REFUSED=1 READY_BREAK=1
k=0
for r in $(seq 1 $N); do for f in 1 0; do
  k=$((k+1)); id=$(printf 'L%02d-f%s' $k $f)
  ok=0
  for i in $(seq 1 ${WAIT_TRIES:-90}); do
    l=$(uptime | sed 's/.*averages: //' | awk '{gsub(",","",$1); print $1}')
    if (( l < 2.0 )); then ok=1; break; fi
    sleep 10
  done
  if (( ! ok )); then echo "load never < 2 before $id (last $l)"; exit 1; fi
  echo "== $id flag $f load1 $l ($(uptime | sed 's/.*averages: //'))"
  echo "load at start: $l" > $O/$id.load
  FLAG=$f node spike/segmem/live8.mjs $O/$id > $O/$id.out 2>&1 || echo "$id run failed"
  node spike/segmem/seq10_sum.mjs $O/$id $f $l $O/$id.json
  cat $O/$id.json; echo
done; done
echo DONE
