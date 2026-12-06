"""Segment-memory spike core: app-port streaming (modes A/B/C/D) on the Duality teacher, torch fp32. No edits to spike/duality or spike/duality_ft.
  A baseline | B look-back 0.5 s | C look-back 1.0 s | D segment memory (time-axis attention keys/values from [cache | current], RoPE continues from the cache).
Geometry = eval_duality.py: 175 frames, HOP 441, BLOCK 67456, OV 8832, chunk (175-1)*441 = 76734.
Mode D cache: per time-transformer layer, the layer-input hidden states [B*bands, Lc, dim] of the previous chunk's first Lc frames (those lying before the current chunk's
first frame). Current chunk frame 0 = previous chunk sample BLOCK = frame 152.96, so Lc = ceil(67456/441) = 153 and the cache is 17 samples (0.039 frame) late: the
cache frame 152 sits at 67032, the 'ideal' frame 153 at 67473; the model sees cache frames at positions -153..-1 where the true offset is -152.96..-0.96."""
import pathlib, sys
import numpy as np, torch
from einops import rearrange

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'duality_ft')); sys.path.insert(0, str(HERE.parent / 'finetune'))
import duality_torch as dt
from eval_kara2_ft import clips, ci, sdr  # noqa: F401

HOP, FR, BLOCK, OV = 441, 175, 67456, 8832
CHUNK = (FR - 1) * HOP
LC = -(-BLOCK // HOP)  # 153
LB = {'A': 0, 'B': 22050, 'C': 44100, 'D': 0}


def set_geometry(hop, fr, block, ov=8832):  # module globals are read at call time by mem_attn / stream / Stepper (models.py: deux hop 441, sw hop 512)
    global HOP, FR, BLOCK, OV, CHUNK, LC
    HOP, FR, BLOCK, OV = hop, fr, block, ov; CHUNK = (FR - 1) * HOP; LC = -(-BLOCK // HOP)


def mem_attn(att, x, cache):  # mbr.Attention.forward with keys/values from [cache | x]; x [N,T,D], cache [N,Lc,D] or None
    xn = att.norm(x); T = x.shape[1]; Lc = 0 if cache is None else cache.shape[1]
    src = xn if Lc == 0 else torch.cat([att.norm(cache), xn], 1)
    w = att.to_qkv.weight; hd = att.heads * (w.shape[0] // 3 // att.heads)
    q = rearrange(xn @ w[:hd].T, 'b n (h d) -> b h n d', h=att.heads)
    k, v = rearrange(src @ w[hd:].T, 'b n (kv h d) -> kv b h n d', kv=2, h=att.heads)
    q = att.rotary_embed.rotate_queries_or_keys(q, offset=Lc)  # query positions Lc..Lc+T-1 == 0..T-1 with the cache at -Lc..-1 (RoPE is relative)
    k = att.rotary_embed.rotate_queries_or_keys(k)
    out = att.attend(q, k, v)
    out = out * rearrange(att.to_gates(xn), 'b n h -> b h n 1').sigmoid()
    return att.to_out(rearrange(out, 'b h n d -> b n (h d)'))


def core_mem(core, x, caches):  # dt.Core.forward with memory; caches: list per layer of [B*F,Lc,D] or None. Returns masks, new caches (layer inputs of frames [0:LC], detached)
    bs = core.m.band_split; outs, o = [], 0
    for w, net in zip(bs.dim_inputs, bs.to_features):
        outs.append(net(x[..., o:o + w]).unsqueeze(-2)); o += w
    x = dt.hcat(outs, -2); new = []
    for i, (tt, ft) in enumerate(core.m.layers):
        assert len(tt.layers) == 1
        x = rearrange(x, 'b t f d -> b f t d'); b, f, t, dd = x.shape
        h = x.reshape(b * f, t, dd); new.append(h[:, :LC].detach())
        attn, ff = tt.layers[0]
        h = mem_attn(attn, h, caches[i]) + h; h = ff(h) + h; h = tt.norm(h)
        x = h.reshape(b, f, t, dd)
        x = rearrange(x, 'b f t d -> b t f d').reshape(b * t, f, dd)
        x = ft(x).reshape(b, t, f, dd)
    return dt.hcat([mlp(x[..., i, :]) for i, mlp in enumerate(core.m.mask_estimators[0].to_freqs)], -1), new


@torch.no_grad()
def vocals_mem(core, raw, caches):  # raw [B,2,n] -> vocals, new caches
    x, st = dt.core_features(core, raw); m, new = core_mem(core, x, caches)
    return dt.apply_masks(core, st, m), new


@torch.no_grad()
def vocals_plain(core, raw):
    x, st = dt.core_features(core, raw); return dt.apply_masks(core, st, core(x))


class Stepper:  # one model call per chunk; keeps the mode D cache; records per-chunk seconds (device synced)
    def __init__(self, core, mode, dev):
        self.core, self.mode, self.dev, self.cache, self.times = core, mode, dev, None, []; self.nout = getattr(core, 'nout', 2)

    def reset(self): self.cache = None

    def __call__(self, c):  # c [2, LB+CHUNK] -> vocals [2, LB+CHUNK]
        sync(self.dev); t0 = __import__('time').perf_counter()
        x = torch.from_numpy(c)[None].to(self.dev)
        if hasattr(self.core, 'mem_run'):  # models.MemModel (deux, sw): [B, nout, n]
            if self.mode == 'D': v, self.cache = self.core.mem_run(x, self.cache)
            else: v = self.core.plain_run(x)
        elif self.mode == 'D':
            v, self.cache = vocals_mem(self.core, x, self.cache or [None] * len(self.core.m.layers))
        else:
            v = vocals_plain(self.core, x)
        v = v[0].float().cpu().numpy(); sync(self.dev); self.times.append(__import__('time').perf_counter() - t0)
        return v


def sync(dev):
    if dev.type == 'mps': torch.mps.synchronize()
    elif dev.type == 'cuda': torch.cuda.synchronize()


def stream(step, mix, lb=0):  # mix [2,N] float32 -> vocals [2,N]; eval_duality.stream with `lb` extra past samples in front of the chunk (their output dropped)
    K = CHUNK - BLOCK; E = K - OV; N = mix.shape[1]
    ramp = 0.5 - 0.5 * np.cos(np.pi * (np.arange(OV) + 0.5) / OV)
    nc = getattr(step, 'nout', 2)  # output rows per call (2 = one stereo stem)
    c = np.zeros((2, lb + CHUNK), np.float32); tail = np.zeros((nc, OV), np.float32); out = np.zeros((nc, N), np.float32)
    for b in range(-(-(N + OV) // BLOCK)):
        blk = np.zeros((2, BLOCK), np.float32); seg = mix[:, b * BLOCK:min(N, (b + 1) * BLOCK)]; blk[:, :seg.shape[1]] = seg
        c[:, :lb + K] = c[:, BLOCK:].copy(); c[:, lb + K:] = blk
        v = step(c)[:, lb:]
        o = v[:, E:E + BLOCK].copy(); o[:, :OV] = tail * (1 - ramp) + o[:, :OV] * ramp; tail = v[:, E + BLOCK:E + BLOCK + OV]
        u0 = b * BLOCK - OV; lo, hi = max(0, u0), min(N, u0 + BLOCK); out[:, lo:hi] = o[:, lo - u0:hi - u0]
    return out
