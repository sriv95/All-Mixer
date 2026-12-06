"""Parity for deux / sw: memory path with an empty cache (None, and zero-length tensors) vs the stock model forward, same real chunk, fp32.
  .venv/bin/python -I spike/segmem/parity_models.py --model deux|sw [--device cpu|mps] [--geom 3s|5s] [--out f.json]"""
import argparse, json, sys
import numpy as np, torch

sys.path.insert(0, str(__import__('pathlib').Path(__file__).resolve().parent))
import segmem as S, models as M

ap = argparse.ArgumentParser(); ap.add_argument('--model', choices=['deux', 'sw'], required=True); ap.add_argument('--device', default='cpu'); ap.add_argument('--geom', default='3s'); ap.add_argument('--out')
a = ap.parse_args(); dev = torch.device(a.device); fr, block, swfr = M.GEOMS[a.geom]
S.set_geometry(M.HOPS[a.model], swfr if a.model == 'sw' else fr, block)
name, mix, _ = next(S.clips(json.load(open(S.HERE.parent / 'finetune/eval_set.json')), None))
x = torch.from_numpy(mix[:, 44100:44100 + S.CHUNK].copy())[None].to(dev)
mm = M.MemModel(a.model, dev)
va = mm.plain_run(x).cpu()
vn, cache = mm.mem_run(x, None); vn = vn.cpu()
dim = cache[0].shape[-1]
v0, _ = mm.mem_run(x, [torch.zeros(cache[0].shape[0], 0, dim, device=dev)] * mm.nl); v0 = v0.cpu()
v2, _ = mm.mem_run(x, cache)
mm.ctx.mode = 'plain'  # mem_run leaves the patches in mem mode
direct = float((mm.m(x.cpu())[:, 0].reshape(va.shape) - va).abs().max()) if a.model == 'deux' and dev.type == 'cpu' else None  # deux plain_run vs the model's own forward() (cpu)
r = dict(direct_forward_vs_plain_run=direct, model=a.model, device=str(dev), geom=a.geom, chunk=name, hop=S.HOP, frames=S.FR, samples=S.CHUNK, lc=S.LC, out=list(va.shape), peak=float(va.abs().max()),
         d_none_vs_stock=float((va - vn).abs().max()), d_empty_tensor_vs_stock=float((va - v0).abs().max()), nonempty_cache_changes=float((v2.cpu() - va).abs().max()), cache_shape=list(cache[0].shape))
print(json.dumps(r))
if a.out: json.dump(r, open(a.out, 'w'), indent=1)
