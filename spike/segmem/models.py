"""Segment memory for the stock whole-model forward of deux (Mel-Band RoFormer, 2 stems) and sw (BS-RoFormer SW, 6 stems), no edits to the models or the venv package.
Each time-attention instance gets an instance-level `forward` (runtime patch): mode 'plain' runs the class's own forward, mode 'mem' runs attention with keys/values from [cache | current]
(RoPE continues from the cache, same maths as segmem.mem_attn) and records the layer input of the first LC frames as the next cache. The model's own stft / masks / istft stay untouched.
  deux: spike/duality/mel_band_roformer.py (loader eval_deux.load); sw: audio_separator BSRoformer, config flash_attn forced off (manual attention, same maths, counted by FlopCounterMode).
Geometry: segmem.HOP/FR/BLOCK/OV/LC module globals, set with segmem.set_geometry (read at call time)."""
import json, pathlib, sys
import numpy as np, soundfile as sf, torch, yaml
from einops import rearrange

import segmem as S

ROOT = S.HERE.parents[1]
CACHE = pathlib.Path(__import__('os').environ.get('MODELS_CACHE') or ROOT / '.cache/models')  # MODELS_CACHE: models dir on another machine (the PC)
SW_STEMS = ['bass', 'drums', 'other', 'vocals', 'guitar', 'piano']  # order of the model's outputs (scripts/export-roformer.py SW_STEMS)
HOPS = {'duality': 441, 'deux': 441, 'sw': 512}
# deux = planRof(3 s / 5 s, baseMs 702) from src/ml/rof-plan.ts (bun-run: 166/63488, 276/112000; both memory off and on). The 5s sw tuple is the older 2.45 s plan, kept for sw only.
DEUX_GEOMS = {'3s': (166, 63488, 143), '5s': (276, 112000, 230)}
GEOMS = {'3s': (166, 63488, 143), '5s': (267, 108032, 230)}  # (hop-441 frames, block samples, sw frames); sw block 63488 = 124*512, 108032 = 211*512 exactly


def deux_state_dict(path):  # candidate deux checkpoint -> MelBandRoformer state dict: plain / {'state_dict'|'model'} / keys prefixed 'm.' (export-roformer Core wrapper)
    ck = torch.load(path, map_location='cpu', weights_only=False)  # trusted local file
    sd = next((ck[k] for k in ('state_dict', 'model') if isinstance(ck.get(k), dict)), ck)
    return {(k[2:] if k.startswith('m.') else k): v for k, v in sd.items()}


class Ctx:
    def __init__(self): self.mode, self.caches, self.new = 'plain', None, None


def _rot(att, kind, t, total, offset):  # rotary positions [offset, total) of a [N,H,T,d] tensor, total - offset == T
    r = att.rotary_embed
    if kind == 'deux': return r.rotate_queries_or_keys(t, offset=offset)
    from audio_separator.separator.uvr_lib_v5.roformer.rotary import _float32_frequencies
    from rotary_embedding_torch.rotary_embedding_torch import apply_rotary_emb
    fr = _float32_frequencies(r, seq_len=total, device=t.device)[offset:]
    return apply_rotary_emb(fr, t, seq_dim=-2).to(t.dtype)


def mem_attn(att, kind, x, cache):  # Attention.forward with keys/values from [cache | x]; x [N,T,D], cache [N,Lc,D] or None
    xn = att.norm(x); T = x.shape[1]; Lc = 0 if cache is None else cache.shape[1]
    src = xn if Lc == 0 else torch.cat([att.norm(cache), xn], 1)
    w = att.to_qkv.weight; hd = att.heads * (w.shape[0] // 3 // att.heads)
    q = rearrange(xn @ w[:hd].T, 'b n (h d) -> b h n d', h=att.heads)
    k, v = rearrange(src @ w[hd:].T, 'b n (kv h d) -> kv b h n d', kv=2, h=att.heads)
    q = _rot(att, kind, q, Lc + T, Lc); k = _rot(att, kind, k, Lc + T, 0)
    out = att.attend(q, k, v)
    out = out * rearrange(att.to_gates(xn), 'b n h -> b h n 1').sigmoid()
    return att.to_out(rearrange(out, 'b h n d -> b n (h d)'))


class MemModel:  # one stock model + its time-attention patches; .nl layers, .nout output rows per call (picked stems x 2 channels)
    def __init__(self, name, dev, ckpt=None):  # ckpt: deux only, candidate weights over the shipped ones
        assert name == 'deux' or not ckpt, '--ckpt is deux only'
        self.name, self.dev, self.ctx = name, dev, Ctx()
        if name == 'deux':
            import mel_band_roformer as mbr  # vendored, on sys.path via duality_torch (segmem); same load as spike/duality/eval_deux.load (that module imports eval_long/eval_short, absent from the repo)
            cfg = yaml.unsafe_load(open(CACHE / 'deux-config.yaml')); cfg['model']['flash_attn'] = False
            self.m = mbr.MelBandRoformer(**cfg['model']); sd = torch.load(CACHE / 'becruily_deux.ckpt', map_location='cpu', weights_only=False)  # trusted local file
            self.m.load_state_dict(deux_state_dict(ckpt) if ckpt else sd.get('state_dict', sd), strict=True); self.picks, self.kind = [0], 'deux'
        else:
            from audio_separator.separator.uvr_lib_v5.roformer import bs_roformer as bsr
            cfg = yaml.unsafe_load(open(CACHE / 'sw-BS-Rofo-SW-Fixed.yaml')); cfg['model']['flash_attn'] = False
            if not cfg['model'].get('linear_transformer_depth'): cfg['model'].pop('linear_transformer_depth', None)
            self.m = bsr.BSRoformer(**cfg['model']); self.m.load_state_dict(torch.load(CACHE / 'BS-Rofo-SW-Fixed.ckpt', map_location='cpu', weights_only=True), strict=True)
            self.picks, self.kind = [SW_STEMS.index(s) for s in ('vocals', 'drums', 'bass')], 'sw'
        self.m = self.m.to(dev).eval(); self.nout = 2 * len(self.picks); self.atts = []
        for layer in self.m.layers:
            tt = layer[-2]; assert len(tt.layers) == 1  # (linear,) time, freq
            self.atts.append(tt.layers[0][0])
        self.nl = len(self.atts)
        for i, att in enumerate(self.atts): att.forward = self._fwd(i, att)

    def _fwd(self, i, att):
        ctx, kind, stock = self.ctx, self.kind, type(att).forward

        def f(x):
            if ctx.mode == 'plain': return stock(att, x)
            ctx.new[i] = x[:, :S.LC].detach()  # layer input of the frames lying before the next chunk's first frame
            return mem_attn(att, kind, x, ctx.caches[i])
        return f

    @torch.no_grad()
    def _run(self, x, mode, caches):
        self.ctx.mode, self.ctx.caches, self.ctx.new = mode, caches, [None] * self.nl
        if self.kind == 'deux':  # the model's own forward moves mps input to cpu but keeps its net on mps: same steps by hand, stft/istft on cpu, net on the device
            st = self.m.encode_stft(x.cpu()); out = self.m.decode_istft(st, self.m.net_forward(st.to(x.device)).cpu()).to(x.device)
        else: out = self.m(x)
        if out.ndim == 3: out = out[:, None]  # [B, stems, 2, n]
        return out[:, self.picks].reshape(out.shape[0], -1, out.shape[-1]), list(self.ctx.new)

    def plain_run(self, x): return self._run(x, 'plain', None)[0]

    def mem_run(self, x, caches): return self._run(x, 'mem', caches or [None] * self.nl)


def clips_stems(items, root, names):  # S.clips with more stems: yields name, mix [2,N], {stem: [2,N]}
    for it in items:
        d = pathlib.Path(root) / pathlib.Path(it['dir']).name if root else pathlib.Path(it['dir'])
        a0 = int(it['start'] * 44100); a1 = a0 + int(it['dur'] * 44100); r = {}
        for n in ['mixture'] + list(names):
            x, sr = sf.read(d / f'{n}.wav', dtype='float32'); assert sr == 44100, d; r[n] = x.T[:, a0:a1].copy()
        yield it['name'], r.pop('mixture'), r
