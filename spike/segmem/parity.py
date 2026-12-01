"""Parity: mode D with an empty cache vs mode A on the same chunk (real song chunk, fp32). Must be < 1e-4 max abs.
  .venv/bin/python -I spike/segmem/parity.py [--device cpu|mps]"""
import argparse, json, pathlib, sys
import numpy as np, torch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import segmem as S

ap = argparse.ArgumentParser(); ap.add_argument('--device', default='cpu'); ap.add_argument('--out'); a = ap.parse_args(); dev = torch.device(a.device)
name, mix, _ = next(S.clips(json.load(open(S.HERE.parent / 'finetune/eval_set.json')), None))
x = torch.from_numpy(mix[:, 441 * 100:441 * 100 + S.CHUNK].copy())[None]
core = S.dt.load(dev).eval()
va = S.vocals_plain(core, x.to(dev)).cpu()
vd, cache = S.vocals_mem(core, x.to(dev), [None] * len(core.m.layers)); vd = vd.cpu()
vd0, _ = S.vocals_mem(core, x.to(dev), [torch.zeros(60, 0, 384, device=dev)] * len(core.m.layers)); vd0 = vd0.cpu()
print(f'device {dev} chunk {name} out {tuple(va.shape)} peak |A| {va.abs().max():.3f}')
r = dict(device=str(dev), chunk=name, threshold=1e-4, d_none_vs_a=float((va - vd).abs().max()), d_empty_tensor_vs_a=float((va - vd0).abs().max()))
print(f'PARITY max abs diff D(empty cache=None) vs A: {(va - vd).abs().max():.3e}')
print(f'PARITY max abs diff D(empty cache tensor [60,0,384]) vs A: {(va - vd0).abs().max():.3e}')
v2, _ = S.vocals_mem(core, x.to(dev), cache); print(f'nonempty cache (same chunk fed back) changes output by max abs {(v2.cpu() - va).abs().max():.3e} (sanity: must be > 0)')
if dev.type != 'cpu':
    vc = S.vocals_plain(S.dt.load(torch.device('cpu')).eval(), x); print(f'{dev} A vs cpu A max abs diff {(va - vc).abs().max():.3e}')
if a.out: json.dump(r, open(a.out, 'w'), indent=1)
