"""Reference + scoring for web_bench.mjs (accuracy on WebGPU).
  .venv/bin/python -I spike/segmem/web_bench_ref.py ref  <dir> [--chunks 6]   # x_i.f32, mA_i.f32 (torch fp32 plain), mD_i.f32 (torch fp32 mode D)
  .venv/bin/python -I spike/segmem/web_bench_ref.py eval <dir> [--chunks 6]   # reads gA_i.f32 / gD_i.f32 written by web_bench.mjs (WebGPU fp16 today / cached)
Same framing as parity_onnx.py (166 frames, block 63488, keep 144). SDR is over the emitted blocks of the vocals wave."""
import argparse, pathlib, sys
import numpy as np, soundfile as sf, torch
HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parent / 'duality_ft'))
import duality_torch as dt
import segmem as S
ap = argparse.ArgumentParser(); ap.add_argument('mode', choices=['ref', 'eval']); ap.add_argument('dir'); ap.add_argument('--chunks', type=int, default=6); a = ap.parse_args()
d = pathlib.Path(a.dir); d.mkdir(parents=True, exist_ok=True)
FR, BLOCK, HOP, OV = 166, 63488, 441, 8832
CH = (FR - 1) * HOP; K = CH - BLOCK; E = K - OV; KEEP = -(-BLOCK // HOP)
S.LC = KEEP
song = sorted((dt.ROOT / '.cache/musdb18hq/test').iterdir())[0]
mix, _ = sf.read(song / 'mixture.wav', start=44100 * 30, frames=BLOCK * a.chunks + K, dtype='float32'); mix = mix.T.copy()
core = dt.load('cpu').eval()
sdr = lambda ref, est: float(10 * np.log10((ref ** 2).sum() / max(((ref - est) ** 2).sum(), 1e-20)))
c = np.zeros((2, CH), np.float32); cache = [None] * 6
W = {'A': [], 'D': [], 'gA': [], 'gD': []}; rows = []
for b in range(a.chunks):
    c[:, :K] = c[:, BLOCK:].copy() if b else 0; c[:, K:] = mix[:, b * BLOCK:(b + 1) * BLOCK]
    with torch.no_grad():
        x, st = dt.core_features(core, torch.from_numpy(c)[None])
        if a.mode == 'ref':
            mA = core(x); mD, cache = S.core_mem(core, x, cache)
            x.numpy().astype(np.float32).tofile(d / f'x_{b}.f32'); mA.numpy().astype(np.float32).tofile(d / f'mA_{b}.f32'); mD.numpy().astype(np.float32).tofile(d / f'mD_{b}.f32')
            print(b, 'ref written', flush=True); continue
        mA = core(x); mD, cache = S.core_mem(core, x, cache)
        W['A'].append(dt.apply_masks(core, st, mA)[0].numpy()); W['D'].append(dt.apply_masks(core, st, mD)[0].numpy())
        for k, ref in (('gA', mA), ('gD', mD)):
            g = torch.from_numpy(np.fromfile(d / f'{k}_{b}.f32', np.float32).reshape(ref.shape))
            fin = torch.isfinite(g); diff = (torch.where(fin, g, torch.zeros_like(g)) - ref).abs()
            W[k].append(dt.apply_masks(core, st, torch.where(fin, g, torch.zeros_like(g)))[0].numpy())
            rows.append((k, b, float(diff.max()), float(diff.mean()), int((~fin).sum())))
if a.mode == 'eval':
    for r in rows: print('%s step %d maxdiff %.3e meandiff %.3e nonfinite %d' % r)
    cat = lambda k: np.concatenate([v[:, E:E + BLOCK] for v in W[k]], 1)
    print('SDR today fp16 WebGPU vs torch fp32 mode A: %.2f dB' % sdr(cat('A'), cat('gA')))
    print('SDR cached fp16 WebGPU vs torch fp32 mode D: %.2f dB' % sdr(cat('D'), cat('gD')))
    print('(info) SDR torch mode A vs mode D: %.2f dB' % sdr(cat('A'), cat('D')))
