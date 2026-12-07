"""CPU ORT fp16 reference masks for web_smoke_kv.mjs (replaces the unsaved scratchpad cpu16.py).
Reads x_i.f32 + meta.json from a `parity_segmem_onnx.py --dump <dir>` run, runs a model file chained on CPU ORT, writes <prefix>_i.f32 masks into <dir>.
  memory file (meta nl>0): step 0 empty fp16 cache, keep [meta.keep] every step, cache fed back (same feed as web_smoke_kv.mjs).
  --model <file.onnx>: run that file instead of meta.file; with --plain it has only input x (shipped deux.onnx / sw.onnx), no cache.
  .venv/bin/python -I spike/segmem/cpu16_ref.py <dump-dir> [--model f.onnx --plain] [--prefix mf]
Then: node spike/segmem/web_smoke_kv.mjs <dir-with-meta> <prefix>   (for --plain write a meta with "mem": false and "file")."""
import argparse, json, pathlib
import numpy as np, onnxruntime as ort

ap = argparse.ArgumentParser(); ap.add_argument('dir'); ap.add_argument('--model'); ap.add_argument('--plain', action='store_true'); ap.add_argument('--prefix', default='mf'); a = ap.parse_args()
d = pathlib.Path(a.dir); meta = json.load(open(d / 'meta.json')); T, F, nl, nb, keep = meta['T'], meta['F'], meta['nl'], meta['nb'], meta['keep']
s = ort.InferenceSession(a.model or meta['file'], providers=['CPUExecutionProvider'])
cache = [np.zeros((nb, 0, 512), np.float16)] * (2 * nl); names = [f'cache_{t}_{i}' for t in 'kv' for i in range(nl)]  # ORT outputs after masks come in this order (all k, then all v)
for b in range(meta['chunks']):
    x = np.fromfile(d / f'x_{b}.f32', np.float32).reshape(1, T, F)
    feed = {'x': x} if a.plain else {'x': x, 'keep': np.array([keep], np.int64), **dict(zip(names, cache))}
    o = s.run(None, feed)
    if not a.plain: cache = o[1:]
    o[0].astype(np.float32).tofile(d / f'{a.prefix}_{b}.f32'); print(f'chunk {b} masks {o[0].shape} peak {float(np.abs(o[0]).max()):.2f}', flush=True)
