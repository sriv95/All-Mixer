"""Dump chained features x and CPU-ORT fp16 reference masks for web_smoke.mjs.
  .venv/bin/python -I spike/segmem/web_smoke_dump.py <outdir> [--chunks 6]
Writes x_<i>.f32, m_<i>.f32 (masks, 1x166x7916). Same framing as parity_onnx.py."""
import argparse, pathlib, sys
import numpy as np, onnxruntime as ort, soundfile as sf, torch
HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parent / 'duality_ft'))
import duality_torch as dt
ap = argparse.ArgumentParser(); ap.add_argument('out'); ap.add_argument('--chunks', type=int, default=6); a = ap.parse_args()
out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)
FR, BLOCK, HOP, NL = 166, 63488, 441, 6
CH = (FR - 1) * HOP; K = CH - BLOCK; KEEP = -(-BLOCK // HOP)
s = ort.InferenceSession(str(dt.ROOT / 'models-out/segmem/duality_segmem_fp16.onnx'), providers=['CPUExecutionProvider'])
song = sorted((dt.ROOT / '.cache/musdb18hq/test').iterdir())[0]
mix, _ = sf.read(song / 'mixture.wav', start=44100 * 30, frames=BLOCK * a.chunks + K, dtype='float32'); mix = mix.T.copy()
core = dt.load('cpu').eval()
c = np.zeros((2, CH), np.float32); cache = [np.zeros((60, 0, 384), np.float32)] * NL
for b in range(a.chunks):
    c[:, :K] = c[:, BLOCK:].copy() if b else 0; c[:, K:] = mix[:, b * BLOCK:(b + 1) * BLOCK]
    with torch.no_grad(): x, st = dt.core_features(core, torch.from_numpy(c)[None])
    x = x.numpy().astype(np.float32)
    o = s.run(None, {'x': x, 'keep': np.array([KEEP], np.int64), **{f'cache_{i}': cache[i] for i in range(NL)}})
    cache = o[1:]; x.tofile(out / f'x_{b}.f32'); o[0].astype(np.float32).tofile(out / f'm_{b}.f32')
    print(b, x.shape, o[0].shape, int((~np.isfinite(o[0])).sum()))
