"""ONNX (fp32 / fp16, CPU ORT) vs torch mode D, chained like the app (eval_duality.stream framing), on a real MUSDB test clip; plus empty-cache vs today's export.
  .venv/bin/python -I spike/segmem/parity_onnx.py --dir models-out/segmem [--frames 166] [--chunks 6] [--old models-out/segmem/old/duality_fp32.onnx]
Geometry from src/ml/rof-plan.ts planRof(3 s, baseMs 701.8) = 166 frames, block 63488, overlap 8832 (--frames/--block override). cache keep = ceil(block/441)."""
import argparse, pathlib, sys
import numpy as np, onnxruntime as ort, soundfile as sf, torch

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parent / 'duality_ft'))
import duality_torch as dt
import segmem as S

ap = argparse.ArgumentParser()
ap.add_argument('--dir', required=True); ap.add_argument('--frames', type=int, default=166); ap.add_argument('--block', type=int, default=63488)
ap.add_argument('--chunks', type=int, default=6); ap.add_argument('--keep', type=int); ap.add_argument('--old'); ap.add_argument('--song', type=int, default=0); a = ap.parse_args()
HOP, OV = 441, 8832
CH = (a.frames - 1) * HOP; K = CH - a.block; E = K - OV; KEEP = a.keep or -(-a.block // HOP); NL = 6
root = pathlib.Path(a.dir)
sess = lambda p: ort.InferenceSession(str(p), providers=['CPUExecutionProvider'])
sx = {'fp32': sess(root / 'duality_segmemkv_fp32.onnx'), 'fp16': sess(root / 'duality_segmemkv_fp16.onnx')}
mus = pathlib.Path(dt.ROOT / '.cache/musdb18hq/test'); song = sorted(mus.iterdir())[a.song]
mix, _ = sf.read(song / 'mixture.wav', start=44100 * 30, frames=a.block * a.chunks + K, dtype='float32'); mix = mix.T.copy()
S.LC = KEEP  # the torch reference keeps the same number of frames
core = dt.load('cpu').eval()
sdr = lambda ref, est: float(10 * np.log10((ref ** 2).sum() / max(((ref - est) ** 2).sum(), 1e-20)))


KVMAX = {'fp32': 0.0, 'fp16': 0.0}
empty = lambda k: [np.zeros((60, 0, 512), np.float16 if k == 'fp16' else np.float32)] * (2 * NL)
names = lambda: [f'cache_{t}_{i}' for t in 'kv' for i in range(NL)]


def run_onnx(s, x, cache, k=None):
    feed = {'x': x, 'keep': np.array([KEEP], np.int64), **dict(zip(names(), cache))}
    o = s.run(None, feed)
    if k: KVMAX[k] = max(KVMAX[k], max(float(np.abs(t.astype(np.float32)).max()) for t in o[1:]))
    return o[0], o[1:]


c = np.zeros((2, CH), np.float32); tcache = [None] * NL; cache = {k: empty(k) for k in sx}
vt, vo = [], {k: [] for k in sx}; print(f'song {song.name} frames {a.frames} chunk {CH} block {a.block} keep {KEEP}')
print('chunk | ' + ' | '.join(f'{k}: masks maxdiff, wave maxdiff, nonfinite' for k in sx))
for b in range(a.chunks):
    c[:, :K] = c[:, a.block:].copy() if b else 0; c[:, K:] = mix[:, b * a.block:(b + 1) * a.block]
    raw = torch.from_numpy(c)[None]
    with torch.no_grad():
        x, st = dt.core_features(core, raw); m, new = S.core_mem(core, x, tcache); w = dt.apply_masks(core, st, m)[0].numpy(); tcache = new
    vt.append(w); line = f'{b} | '
    for k, s in sx.items():
        mo, cache[k] = run_onnx(s, x.numpy(), cache[k], k)
        wo = dt.apply_masks(core, st, torch.from_numpy(mo))[0].numpy(); vo[k].append(wo)
        line += f'{k}: {np.abs(mo - m.numpy()).max():.2e}, {np.abs(wo - w).max():.2e}, {int((~np.isfinite(mo)).sum())} | '
    print(line, flush=True)
for k in sx:
    ref, est = np.concatenate([v[:, E:E + a.block] for v in vt], 1), np.concatenate([v[:, E:E + a.block] for v in vo[k]], 1)
    print(f'{k}: output SDR vs torch mode D over {a.chunks} chunks (emitted blocks) {sdr(ref, est):.2f} dB, max abs diff {np.abs(ref - est).max():.3e}')
# empty cache vs today's export (and torch plain)
c = np.zeros((2, CH), np.float32); c[:, K:] = mix[:, :a.block]; x, st = dt.core_features(core, torch.from_numpy(c)[None]); xn = x.numpy()
with torch.no_grad(): plain = core(x).numpy()
print(f'empty cache: torch plain vs ONNX fp32 {np.abs(run_onnx(sx["fp32"], xn, empty("fp32"))[0] - plain).max():.2e}')
print('K/V cache max abs (post-projection, pre-RoPE, all layers):', KVMAX)
if a.old:
    old = sess(a.old).run(None, {'x': xn})[0]
    for k, s in sx.items():
        m0 = run_onnx(s, xn, empty(k))[0]; print(f'empty cache: new {k} vs today fp32 export: masks max abs diff {np.abs(m0 - old).max():.3e}' + ('' if k == 'fp32' else f' (fp16 vs fp32 export; mean {np.abs(m0 - old).mean():.2e})'))
