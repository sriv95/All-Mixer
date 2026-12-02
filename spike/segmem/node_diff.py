"""Node count by op type: today's Duality fp16 vs K/V cached fp16 (no external data load).
  .venv/bin/python -I spike/segmem/node_diff.py [old.onnx new.onnx]"""
import sys, collections, onnx
a = sys.argv[1] if len(sys.argv) > 1 else 'models-out/segmem/old/duality_fp16.onnx'
b = sys.argv[2] if len(sys.argv) > 2 else 'models-out/segmem/duality_segmemkv_fp16.onnx'
def cnt(p):
    m = onnx.load(p, load_external_data=False); return collections.Counter(n.op_type for n in m.graph.node)
ca, cb = cnt(a), cnt(b)
print('total', sum(ca.values()), sum(cb.values()), 'diff', sum(cb.values()) - sum(ca.values()))
for k in sorted(set(ca) | set(cb), key=lambda k: -abs(cb[k] - ca[k])):
    if cb[k] != ca[k]: print(f'{k:20s} plain {ca[k]:5d} cached {cb[k]:5d} diff {cb[k]-ca[k]:+d}')
