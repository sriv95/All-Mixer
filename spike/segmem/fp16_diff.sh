#!/bin/bash
# s7: WebGPU fp16 vs CPU fp16 mask diff, memory files and shipped files, same inputs (song 0, 6 chunks, 3 s geometry).
#   spike/segmem/fp16_diff.sh <scratch-dir>        (run from the repo root; one browser run at a time)
# Needs <scratch>/dump-{deux,sw} from: .venv/bin/python -I spike/segmem/parity_segmem_onnx.py --model deux|sw --chunks 6 --dump <scratch>/dump-<model>
set -e
S=$(cd "$1" && pwd); R=$(pwd)
for m in deux sw; do
  d=$S/dump-$m
  .venv/bin/python -I spike/segmem/cpu16_ref.py $d
  echo "=== $m memory (WebGPU vs CPU fp16)"; node spike/segmem/web_smoke_kv.mjs $d mf | grep -E "^(1 |5|chrome|adapter|\[page)"
  v=v2; [ $m = sw ] && v=v1
  p=$S/plain-$m; mkdir -p $p; for f in $d/x_*.f32; do ln -sf $f $p/; done
  .venv/bin/python -I -c "
import json,sys
m=json.load(open('$d/meta.json')); m.update(mem=False, file='$R/models-out/hf/$v/$m.onnx'); json.dump(m,open('$p/meta.json','w'))"
  .venv/bin/python -I spike/segmem/cpu16_ref.py $p --plain
  echo "=== $m shipped (WebGPU vs CPU fp16)"; node spike/segmem/web_smoke_kv.mjs $p mf | grep -E "^(1 |5|chrome|adapter|\[page)"
done
