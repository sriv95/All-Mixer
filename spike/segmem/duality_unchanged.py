"""Duality K/V export unchanged by the keep=[n,end] change: old models-out/segmem-r1/duality_segmemkv_fp16.onnx vs a new export of the same ckpt, CPU ORT, random features, non-empty random fp16 cache; max abs diff of masks and all cache outputs.
  .venv/bin/python -I spike/segmem/duality_unchanged.py NEW.onnx [OLD.onnx]"""
import sys, numpy as np, onnxruntime as ort
new, old = sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else 'models-out/segmem-r1/duality_segmemkv_fp16.onnx'
s = lambda p: ort.InferenceSession(p, providers=['CPUExecutionProvider']); so, sn = s(old), s(new)
r = np.random.default_rng(0); nl = 6; T, Lc = 166, 144
x = (r.standard_normal((1, T, 7916)) * 0.5).astype(np.float32)
names = [f'cache_{t}_{i}' for t in 'kv' for i in range(nl)]
cache = {n: (r.standard_normal((60, Lc, 512)) * 0.5).astype(np.float16) for n in names}
for kn, ko in (([144], [144]), ([100], [100]), ([100], [100, 100]), ([144], [144, 144]), ([144], [144, 165])):
    a = so.run(None, {'x': x, 'keep': np.array(kn, np.int64), **cache}); b = sn.run(None, {'x': x, 'keep': np.array(ko, np.int64), **cache})
    if len(ko) == 2 and ko[1] != ko[0]: print(f'old keep {kn} vs new keep {ko}: (different frames, skipped masks) cache shape {b[1].shape}'); a = None
    if a: print(f'old keep {kn} vs new keep {ko}: masks {np.abs(a[0]-b[0]).max():.3e} caches {max(float(np.abs(p.astype(np.float32)-q.astype(np.float32)).max()) for p, q in zip(a[1:], b[1:])):.3e}')
