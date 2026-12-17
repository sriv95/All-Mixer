"""Duality + segment memory (mode D) -> fp32 ONNX -> fp16 ONNX (same recipe as spike/duality_ft/export_duality.py: dynamo, opset 18, to_fp16.py keep_io_types).
  .venv/bin/python -I spike/segmem/export_segmem.py [--ckpt ft.pt] [--out DIR] [--force]   (default models-out/segmem/<ckpt run dir name>; refuses to overwrite without --force)
Contract v2 (K/V cache; L = 6 time-transformer layers, B = 60 bands, HD = heads*dim_head = 512, Fin = 7916; x/masks float32, cache I/O float32 in the fp32 file, float16 in the fp16 file):
  inputs   x         [1, T, Fin]     features, as today (T = frames, dynamic 16..1100 with the cache)
           keep      [1]  int64      frames of THIS chunk to put in the next cache = ceil(block / hop) (144 at the 3 s plan); keep <= T
           cache_k_0 .. cache_k_5, cache_v_0 .. cache_v_5  [60, Lc, 512]  post-projection, PRE-RoPE keys/values of the previous chunk's first `keep` frames; Lc dynamic, 0 = no cache
  outputs  masks     [1, T, Fin]     as today
           cache_k_out_i, cache_v_out_i  [60, keep, 512]   feed back as cache_k_i / cache_v_i of the next step
Lc + T must be <= 1101 (rotary table warmed to WARM_FRAMES in duality_torch).  Keys are cached before RoPE (norm and to_qkv are per-frame, so the cached rows equal a recompute); each step concatenates [cache | chunk] and applies RoPE at positions 0..Lc+T-1, queries offset by Lc, exactly mode D. RoPE is one cos/sin table per model (rotate_half = MatMul with a signed pair-swap matrix), not per layer: about -50 ms at T=112 on M1 WebGPU (s2b)."""
import argparse, pathlib, subprocess, sys
import torch
from torch.export import Dim

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parent / 'duality_ft'))
import duality_torch as dt
from einops import rearrange

MAX_T = 1100  # Lc + T <= WARM_FRAMES (1101)
NL = 6  # Duality time-transformer layers (deux and sw have 12: their layer count is read from the model)


def rope(t, cos, sin, perm):  # t [b,h,n,64]; rotate_half(t) == t @ perm (perm [64,64] signed pair swap), cos/sin [n,64] -> t*cos + rot(t)*sin
    return t * cos + (t @ perm) * sin


def kv_attn(att, x, ck, cv, tab):  # segmem.mem_attn with cached post-projection K/V: x [N,T,D], ck/cv [N,Lc,HD] pre-RoPE. Returns out, new k, new v (pre-RoPE, [N,T,HD]); RoPE = rope() with the model-wide cos/sin tables
    xn = att.norm(x)
    w = att.to_qkv.weight; hd = att.heads * (w.shape[0] // 3 // att.heads)
    q = rearrange(xn @ w[:hd].T, 'b n (h d) -> b h n d', h=att.heads)
    k0, v0 = (xn @ w[hd:].T).split(hd, -1)
    lc = ck.shape[1]; T = q.shape[2]; C, S, P = tab
    k = rearrange(torch.cat([ck.to(k0.dtype), k0], 1), 'b n (h d) -> b h n d', h=att.heads)
    v = rearrange(torch.cat([cv.to(v0.dtype), v0], 1), 'b n (h d) -> b h n d', h=att.heads)
    q = rope(q, C[lc:lc + T].to(q.dtype), S[lc:lc + T].to(q.dtype), P.to(q.dtype))  # queries at positions Lc..Lc+T-1, keys 0..Lc+T-1 (relative RoPE, exactly mode D)
    k = rope(k, C[:lc + T].to(k.dtype), S[:lc + T].to(k.dtype), P.to(k.dtype))
    out = att.attend(q, k, v)
    out = out * rearrange(att.to_gates(xn), 'b n h -> b h n 1').sigmoid()
    return att.to_out(rearrange(out, 'b h n d -> b n (h d)')), k0, v0


def rope_tables(rot, kind='duality'):  # constant cos/sin [1101,64] (warmed freqs of the first layer; every layer has identical freqs) and the signed pair-swap matrix
    if kind == 'duality': fr = rot.cached_freqs.detach().float()
    else:
        from audio_separator.separator.uvr_lib_v5.roformer.rotary import _float32_frequencies
        fr = _float32_frequencies(rot, seq_len=dt.WARM_FRAMES, device=torch.device('cpu')).detach().float()
    P = torch.zeros(64, 64)
    for i in range(32): P[2 * i + 1, 2 * i] = -1.0; P[2 * i, 2 * i + 1] = 1.0
    return fr.cos(), fr.sin(), P


class MemCore(torch.nn.Module):  # segmem.core_mem with the K/V cache as tensors (length 0 = empty) and `keep` as an input. kind: duality | deux | sw (export-roformer.py Core / BsCore plus the cache)
    def __init__(s, core, kind='duality'): super().__init__(); s.core, s.kind = core, kind

    def forward(s, x, keep, *kv):
        nl = len(kv) // 2; cks, cvs = kv[:nl], kv[nl:]
        n = keep[0].item(); e = keep[-1].item()  # keep [1]: the first n frames (end = n); keep [2] = (n, end): the n frames ending at frame `end` (the first frame of the next chunk), end = frames of the block
        torch._check_is_size(n); torch._check_is_size(e); torch._check(n <= e)
        core = s.core; m = core.m; bs = m.band_split; outs, o = [], 0
        for w, net in zip(bs.dim_inputs, bs.to_features):
            outs.append(net(x[..., o:o + w]).unsqueeze(-2)); o += w
        x = dt.hcat(outs, -2); nk, nv = [], []
        tab = rope_tables(m.layers[0][0].layers[0][0].rotary_embed, s.kind)
        if s.kind == 'sw':  # sw.onnx computes its angles IN the graph (arange -> einsum with freqs -> cos/sin), which the fp16 converter turns into fp16 angles; a constant fp32 table rounded to fp16 differs (mask diff 0.06-0.18). Same graph here, once for all layers
            fq = m.layers[0][0].layers[0][0].rotary_embed.freqs; ang = torch.einsum('..., f -> ... f', torch.arange(cks[0].shape[1] + x.shape[1]).to(fq.dtype), fq).repeat_interleave(2, -1)
            tab = (ang.cos(), ang.sin(), tab[2])
        for i, (tt, ft) in enumerate(m.layers):
            x = rearrange(x, 'b t f d -> b f t d'); b, f, t, dd = x.shape
            h = x.reshape(b * f, t, dd)
            attn, ff = tt.layers[0]
            a, k0, v0 = kv_attn(attn, h, cks[i], cvs[i], tab)
            torch._check(e <= k0.shape[1])
            nk.append(k0[:, e - n:e]); nv.append(v0[:, e - n:e])
            h = a + h; h = ff(h) + h; h = tt.norm(h)
            x = h.reshape(b, f, t, dd)
            x = rearrange(x, 'b f t d -> b t f d').reshape(b * t, f, dd)
            x = ft(x).reshape(b, t, f, dd)
        if s.kind == 'sw':
            x = m.final_norm(x)
            masks = torch.cat([dt.hcat([mlp(x[..., i, :]) for i, mlp in enumerate(me.to_freqs)], -1) for me in m.mask_estimators], -1)
        else:
            masks = dt.hcat([mlp(x[..., i, :]) for i, mlp in enumerate(m.mask_estimators[0].to_freqs)], -1)
        return (masks, *nk, *nv)


def cache_io_fp16(src, dst, n_in):  # fp16 file: drop the f32<->f16 Casts keep_io_types put on the cache inputs/outputs; cache I/O becomes float16
    import onnx
    from onnx import TensorProto as TP
    m = onnx.load(src); g = m.graph
    ins = {i.name for i in g.input if i.name.startswith('cache_')}; outs = {o.name for o in g.output if o.name.startswith('cache_')}
    ren, drop = {}, []
    for n in g.node:
        if n.op_type == 'Cast' and n.input[0] in ins: ren[n.output[0]] = n.input[0]; drop.append(n)
        if n.op_type == 'Cast' and n.output[0] in outs: ren[n.input[0]] = n.output[0]; drop.append(n)
    assert len(drop) == len(ins) + len(outs), (len(drop), len(ins), len(outs))
    for n in g.node:
        n.input[:] = [ren.get(t, t) for t in n.input]; n.output[:] = [ren.get(t, t) for t in n.output]
    for n in drop: g.node.remove(n)
    for v in list(g.input) + list(g.output):
        if v.name in ins or v.name in outs: v.type.tensor_type.elem_type = TP.FLOAT16
    topo_sort(g)  # the converter leaves its Casts out of topological order (ORT accepts, onnx.checker does not)
    onnx.save(m, dst)


def topo_sort(g):  # stable Kahn sort of g.node in place (graph inputs, initializers and outer-scope names count as available)
    have = {i.name for i in g.input} | {i.name for i in g.initializer} | {''}
    pending = list(g.node); done = []
    while pending:
        ready = [n for n in pending if all(t in have for t in n.input)]
        assert ready, 'cycle or missing input: ' + pending[0].name
        for n in ready: have.update(n.output)
        done += ready; ids = {id(n) for n in ready}; pending = [n for n in pending if id(n) not in ids]
    for n in list(g.node): g.node.remove(n)
    g.node.extend(done)


def check(*paths):  # onnx.checker on each written model (by path: no 2 GB protobuf limit); raises ValidationError -> non-zero exit
    import onnx
    for p in paths:
        if p: onnx.checker.check_model(str(p)); print('onnx.checker OK', p)


def load_core(ckpt=None, model='duality'):
    if model != 'duality':
        assert not ckpt or model == 'deux', '--ckpt is for duality and deux only'
        return load_shipped(model, ckpt)
    core = dt.load('cpu')
    if ckpt:
        import eval_duality as ed; return ed.load_ckpt(core, ckpt)
    return core.eval()


def load_shipped(name, ckpt_override=None):  # deux / sw: same load as scripts/export-roformer.py export() (its module-level fp16-safe RMSNorm patch applies on import); returns Core / BsCore from that script
    import functools, importlib.util, yaml
    spec = importlib.util.spec_from_file_location('export_roformer', dt.ROOT / 'scripts/export-roformer.py'); er = importlib.util.module_from_spec(spec); spec.loader.exec_module(er)
    ckpt_url, _, config_url, stem = er.MODELS[name]; cache = dt.ROOT / '.cache/models'
    ckpt = cache / ckpt_url.rsplit('/', 1)[1]; cfg = yaml.unsafe_load(open(cache / f'{name}-{config_url.rsplit("/", 1)[1]}'))
    if not cfg['model'].get('linear_transformer_depth'): cfg['model'].pop('linear_transformer_depth', None)
    if name == 'sw':
        m = er.bsr.BSRoformer(**cfg['model']); sd = torch.load(ckpt, map_location='cpu', weights_only=True)
    else:
        er.mbr.MaskEstimator = functools.partial(er.MaskEstimator, mlp_expansion_factor=cfg['model'].get('mlp_expansion_factor', 4))
        m = er.MelBandRoformer(**cfg['model']); sd = torch.load(ckpt, map_location='cpu', weights_only=False)  # trusted local file
    if ckpt_override: sys.path.insert(0, str(HERE)); import models as _M; sd = _M.deux_state_dict(ckpt_override)  # candidate deux weights (same layout as the shipped file)
    m.load_state_dict(sd.get('state_dict', sd) if isinstance(sd, dict) else sd, strict=True); m.eval()
    return (er.BsCore(m) if name == 'sw' else er.Core(m, stem)).eval()


def export(core, out, fp16=True, T=167, Lc=145, force=False, model='duality'):
    out = pathlib.Path(out); out.mkdir(parents=True, exist_ok=True)
    nl = len(core.m.layers); nb = len(core.m.band_split.dim_inputs)  # layers, bands
    fin = 4100 if model == 'sw' else 2 * len(core.m.freq_indices)
    if model == 'duality': core = dt.warm_rotary(core, fin).eval()
    pre = {'duality': 'duality', 'deux': 'deux', 'sw': 'sw'}[model]
    f32, f16 = out / f'{pre}_segmemkv_fp32.onnx', out / f'{pre}_segmemkv_fp16.onnx'
    clash = [p for p in (f32, f16) if p.exists()]
    if clash and not force: sys.exit(f'refusing to overwrite {[str(p) for p in clash]}; pass --force or another --out')
    lc = Dim('cache', min=0, max=MAX_T - 16); fr = Dim('frames', min=16, max=MAX_T); kd = Dim('keepn', min=1, max=2)
    ins = (torch.randn(1, T, fin) * 0.5, torch.tensor([Lc - 1]), *[torch.randn(nb, Lc, 512) for _ in range(2 * nl)])
    ds = ({1: fr}, {0: kd}, tuple({1: lc} for _ in range(2 * nl)))
    names_in = ['x', 'keep'] + [f'cache_{t}_{i}' for t in 'kv' for i in range(nl)]; names_out = ['masks'] + [f'cache_{t}_out_{i}' for t in 'kv' for i in range(nl)]
    with torch.no_grad():
        torch.onnx.export(MemCore(core, model).eval(), ins, str(f32), input_names=names_in, output_names=names_out, opset_version=18, dynamo=True, dynamic_shapes=ds, external_data=False)
    if fp16:
        tmp = out / 'tmp_fp16.onnx'
        subprocess.run([sys.executable, '-I', str(HERE.parent / 'duality_ft/to_fp16.py'), str(f32), str(tmp)], check=True)
        cache_io_fp16(tmp, f16, 2 * nl); tmp.unlink()
    check(f32, f16 if fp16 else None)
    return f32, f16


if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('--model', choices=['duality', 'deux', 'sw'], default='duality'); ap.add_argument('--ckpt', help='duality or deux (candidate torch checkpoint; deux: default out models-out/segmem-deux, give --out to keep the shipped export)'); ap.add_argument('--out', help='default models-out/segmem/<run dir name of --ckpt> (duality), models-out/segmem-<model> otherwise'); ap.add_argument('--force', action='store_true', help='overwrite existing outputs'); a = ap.parse_args()
    out = a.out or str(dt.ROOT / 'models-out' / (f'segmem-{a.model}' + (f'-{pathlib.Path(a.ckpt).resolve().parent.name}' if a.ckpt else '') if a.model != 'duality' else 'segmem') / ('' if a.model != 'duality' else pathlib.Path(a.ckpt).resolve().parent.name if a.ckpt else 'base'))
    f32, f16 = export(load_core(a.ckpt, a.model), out, force=a.force, model=a.model); print('wrote', f32, f16)
