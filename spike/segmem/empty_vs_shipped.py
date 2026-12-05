"""Empty-cache segmem (keep 0, cache reset each step) vs shipped duality.onnx and vs teacher_fp16_fixed.onnx, same CPU EP, same chained input chunks.
  .venv/bin/python -I spike/segmem/empty_vs_shipped.py [--chunks 8] [--frames 166] [--block 63488] [--song 0]
Duality has one stem (vocals, 2 channels). Prints masks and waveform max/mean abs diff and SDR(ref=other, est=segmem)."""
import argparse, pathlib, sys
import numpy as np, onnxruntime as ort, soundfile as sf, torch

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'duality_ft'))
import duality_torch as dt

ap = argparse.ArgumentParser()
ap.add_argument('--frames', type=int, default=166); ap.add_argument('--block', type=int, default=63488)
ap.add_argument('--segmem', default='segmem/duality_segmemkv_fp16.onnx'); ap.add_argument('--chunks', type=int, default=8); ap.add_argument('--song', type=int, default=0); a = ap.parse_args()
HOP, OV, NL = 441, 8832, 6
CH = (a.frames - 1) * HOP; K = CH - a.block
M = dt.ROOT / 'models-out'
sess = lambda p: ort.InferenceSession(str(p), providers=['CPUExecutionProvider'])
seg = sess(M / a.segmem)
refs = {'shipped hf/v2/duality.onnx': sess(M / 'hf/v2/duality.onnx'), 'teacher_fp16_fixed.onnx': sess(M / 'duality-teacher/teacher_fp16_fixed.onnx')}
song = sorted(pathlib.Path(dt.ROOT / '.cache/musdb18hq/test').iterdir())[a.song]
mix, _ = sf.read(song / 'mixture.wav', start=44100 * 30, frames=a.block * a.chunks + K, dtype='float32'); mix = mix.T.copy()
core = dt.load('cpu').eval()
empty = {f'cache_{t}_{i}': np.zeros((60, 0, 512), np.float16) for t in 'kv' for i in range(NL)}
sdr = lambda ref, est: float(10 * np.log10((ref ** 2).sum() / max(((ref - est) ** 2).sum(), 1e-20)))
acc = {k: {'m': [], 'w': [], 'wr': [], 'ws': []} for k in refs}
c = np.zeros((2, CH), np.float32)
print(f'song {song.name} chunks {a.chunks} frames {a.frames} block {a.block}')
for b in range(a.chunks):
    c[:, :K] = c[:, a.block:].copy() if b else 0; c[:, K:] = mix[:, b * a.block:(b + 1) * a.block]
    with torch.no_grad():
        x, st = dt.core_features(core, torch.from_numpy(c)[None])
        ms = seg.run(None, {'x': x.numpy(), 'keep': np.array([0], np.int64), **empty})[0]
        ws = dt.apply_masks(core, st, torch.from_numpy(ms))[0].numpy()
        for k, s in refs.items():
            mr = s.run(None, {'x': x.numpy()})[0]; wr = dt.apply_masks(core, st, torch.from_numpy(mr))[0].numpy()
            d = acc[k]; d['m'].append(np.abs(ms - mr)); d['w'].append(np.abs(ws - wr)); d['wr'].append(wr); d['ws'].append(ws)
for k, d in acc.items():
    m = np.concatenate([t.ravel() for t in d['m']]); w = np.concatenate([t.ravel() for t in d['w']])
    wr, ws = np.concatenate(d['wr'], 1), np.concatenate(d['ws'], 1)
    print(f'segmem(empty,fp16) vs {k}: masks max {m.max():.3e} mean {m.mean():.3e}; vocals wave max {w.max():.3e} mean {w.mean():.3e} (ref peak {np.abs(wr).max():.3f}); SDR L {sdr(wr[0], ws[0]):.2f} R {sdr(wr[1], ws[1]):.2f} dB')
