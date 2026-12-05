#!/bin/zsh
# Interleaved live launches (round-robin) of cached Duality at several keep values plus flag-off reference. Usage: keep_sweep.sh <outdir> <clip.mp4> [rounds=5] [configs="off 144 128 96 64"]
D=$1; CLIP=$2; N=${3:-5}; CF=(${=4:-off 144 128 96 64}); W=${0:A:h}; R=${W:h:h}; mkdir -p $D
n=${#CF}
for i in $(seq 1 $N); do
 for k in $(seq 0 $((n-1))); do c=${CF[$(( (k+i-1)%n+1 ))]}
  pkill -f am-segmem; echo "== $i $c load: $(uptime | sed 's/.*averages: //')"
  if [[ $c == off ]]; then F=0; K=; else F=1; K=$c; fi
  (cd $R && ROOT=$R EXT_DIR=$R/dist MODEL=duality RELOAD=0 CLIP=$CLIP DELAY=3 PLAY_S=0 FLAG=$F SEGMEMKEEP=$K node spike/segmem/live7.mjs $D/$c-$i > $D/$c-$i.out 2>&1)
  echo "rc=$? $(grep -a '^[0-9:]* READY' $D/$c-$i.out | cut -c1-260)"
 done
done; echo ALLDONE
