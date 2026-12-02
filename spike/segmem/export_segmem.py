"""Duality + segment memory (mode D) -> fp32 ONNX -> fp16 ONNX (same recipe as spike/duality_ft/export_duality.py: dynamo, opset 18, to_fp16.py keep_io_types).
  .venv/bin/python -I spike/segmem/export_segmem.py [--ckpt ft.pt] --out DIR   (DIR must be gitignored/temp; default models-out/segmem)
Contract (stage 2 depends on it; L = 6 time-transformer layers, B = 60 bands, D = 384, Fin = 7916, all float32 at the I/O, also in the fp16 file):
  inputs   x         [1, T, Fin]     features, as today (T = frames, dynamic 16..1100 with the cache)
           keep      [1]  int64      frames of THIS chunk to put in the next cache = ceil(block / hop) (144 at the 3 s plan); keep <= T
           cache_0 .. cache_5  [60, Lc, 384]  layer-input hidden states of the previous chunk's first `keep` frames; Lc dynamic, 0 = no cache (first step)
  outputs  masks     [1, T, Fin]     as today
           cache_out_0 .. cache_out_5  [60, keep, 384]   feed back as cache_0..5 of the next step
Lc + T must be <= 1101 (rotary table warmed to WARM_FRAMES in duality_torch).  Attention: queries = the T chunk frames, keys/values = [cache | chunk], RoPE relative (queries offset by Lc)."""
import argparse, pathlib, subprocess, sys
import torch
from torch.export import Dim

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parent / 'duality_ft'))
import duality_torch as dt
from einops import rearrange
from segmem import mem_attn

MAX_T = 1100  # Lc + T <= WARM_FRAMES (1101)
NL = 6


class MemCore(torch.nn.Module):  # segmem.core_mem with the cache as tensors (length 0 = empty) and `keep` as an input
    def __init__(s, core): super().__init__(); s.core = core

    def forward(s, x, keep, c0, c1, c2, c3, c4, c5):
        caches = (c0, c1, c2, c3, c4, c5)
        n = keep[0].item(); torch._check_is_size(n)
        core = s.core; bs = core.m.band_split; outs, o = [], 0
        for w, net in zip(bs.dim_inputs, bs.to_features):
            outs.append(net(x[..., o:o + w]).unsqueeze(-2)); o += w
        x = dt.hcat(outs, -2); new = []
        for i, (tt, ft) in enumerate(core.m.layers):
            x = rearrange(x, 'b t f d -> b f t d'); b, f, t, dd = x.shape
            h = x.reshape(b * f, t, dd); new.append(h[:, :n])
            attn, ff = tt.layers[0]
            h = mem_attn(attn, h, caches[i]) + h; h = ff(h) + h; h = tt.norm(h)
            x = h.reshape(b, f, t, dd)
            x = rearrange(x, 'b f t d -> b t f d').reshape(b * t, f, dd)
            x = ft(x).reshape(b, t, f, dd)
        masks = dt.hcat([mlp(x[..., i, :]) for i, mlp in enumerate(core.m.mask_estimators[0].to_freqs)], -1)
        return (masks, *new)


def load_core(ckpt=None):
    core = dt.load('cpu')
    if ckpt:
        import eval_duality as ed; return ed.load_ckpt(core, ckpt)
    return core.eval()


def export(core, out, fp16=True, T=167, Lc=145):
    out = pathlib.Path(out); out.mkdir(parents=True, exist_ok=True)
    fin = 2 * len(core.m.freq_indices); core = dt.warm_rotary(core, fin).eval()
    f32, f16 = out / 'duality_segmem_fp32.onnx', out / 'duality_segmem_fp16.onnx'
    lc = Dim('cache', min=0, max=MAX_T - 16); fr = Dim('frames', min=16, max=MAX_T)
    ins = (torch.randn(1, T, fin) * 0.5, torch.tensor([Lc - 1]), *[torch.randn(60, Lc, 384) for _ in range(NL)])
    ds = ({1: fr}, None, *[{1: lc} for _ in range(NL)])
    names_in = ['x', 'keep'] + [f'cache_{i}' for i in range(NL)]; names_out = ['masks'] + [f'cache_out_{i}' for i in range(NL)]
    with torch.no_grad():
        torch.onnx.export(MemCore(core).eval(), ins, str(f32), input_names=names_in, output_names=names_out, opset_version=18, dynamo=True, dynamic_shapes=ds, external_data=False)
    if fp16: subprocess.run([sys.executable, '-I', str(HERE.parent / 'duality_ft/to_fp16.py'), str(f32), str(f16)], check=True)
    return f32, f16


if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('--ckpt'); ap.add_argument('--out', default=str(dt.ROOT / 'models-out/segmem')); a = ap.parse_args()
    f32, f16 = export(load_core(a.ckpt), a.out); print('wrote', f32, f16)
