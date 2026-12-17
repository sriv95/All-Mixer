"""Parity of the exported deux / sw segment-memory ONNX (export_segmem.py --model deux|sw), CPU ORT, real audio (MUSDB test song, 8 chained chunks, app geometry):
  (1) fp32 ONNX vs torch memory mode (models.MemModel, mode D: layer-input cache, RoPE continues from the cache): max abs mask diff, chunks chained with the same keep.
  (2) empty cache (keep 0, [bands,0,512] caches) fp16 file vs the shipped models-out/<model>.onnx: max abs mask diff (must be 0.0).
  (3) keep semantics: keep [n, end] returns the n frames ending at `end` (== the keep [end] output sliced), keep [end] == first end frames.
  .venv/bin/python -I spike/segmem/parity_segmem_onnx.py --model deux|sw [--dir models-out/segmem-<model>] [--geom 3s|5s] [--chunks 8] [--out f.json]
Features = input of m.band_split captured while the model's own forward runs on the chunk; torch reference masks = output of the mask estimators (deux: stem 0, sw: all stems, as BsCore)."""
import argparse, json, pathlib, sys
import numpy as np, onnxruntime as ort, soundfile as sf, torch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import segmem as S, models as M

ap = argparse.ArgumentParser(); ap.add_argument('--model', choices=['deux', 'sw'], required=True); ap.add_argument('--dir'); ap.add_argument('--ckpt', help='deux candidate: torch reference loads it (pair with --dir of its export); check (2) vs the shipped onnx is then expected nonzero'); ap.add_argument('--geom', default='3s'); ap.add_argument('--chunks', type=int, default=8); ap.add_argument('--song', type=int, default=0); ap.add_argument('--out'); ap.add_argument('--dump', help='write x_i.f32 (features) and m_i.f32 (fp32 ONNX masks, chained) + meta.json for web_smoke_segmem.mjs'); a = ap.parse_args()
ROOT = S.HERE.parents[1]; d = pathlib.Path(a.dir) if a.dir else ROOT / f'models-out/segmem-{a.model}'
fr, block, swfr = (M.DEUX_GEOMS if a.model == 'deux' else M.GEOMS)[a.geom]; hop = M.HOPS[a.model]; frames = swfr if a.model == 'sw' else fr
S.set_geometry(hop, frames, block); CH, KEEP, OV = S.CHUNK, S.LC, S.OV; K = CH - block
sess = lambda p: ort.InferenceSession(str(p), providers=['CPUExecutionProvider'])
f32, f16 = sess(d / f'{a.model}_segmemkv_fp32.onnx'), sess(d / f'{a.model}_segmemkv_fp16.onnx'); shipped = sess(ROOT / f'models-out/{a.model}.onnx')
nl = sum(1 for i in f32.get_inputs() if i.name.startswith('cache_k_')); nb = f32.get_inputs()[2].shape[0]
song = sorted((ROOT / '.cache/musdb18hq/test').iterdir())[a.song]
mix, _ = sf.read(song / 'mixture.wav', start=44100 * 30, frames=block * a.chunks + K, dtype='float32'); mix = mix.T.copy()
mm = M.MemModel(a.model, torch.device('cpu'), a.ckpt); cap = {}
mm.m.band_split.register_forward_pre_hook(lambda mod, args: cap.__setitem__('x', args[0].detach().clone()))
if a.model == 'sw': mm.m.mask_estimators.register_forward_hook(lambda mod, args, out: None)  # ModuleList has no forward; per-estimator hooks below
outs = {}
for i, me in enumerate(mm.m.mask_estimators): me.register_forward_hook(lambda mod, args, out, i=i: outs.__setitem__(i, out.detach().clone()))
names = [f'cache_{t}_{i}' for t in 'kv' for i in range(nl)]
empty = lambda dt: {n: np.zeros((nb, 0, 512), dt) for n in names}
feed = lambda x, keep, cache: {'x': x, 'keep': np.array(keep, np.int64), **dict(zip(names, cache))}
print(f'{a.model} geom {a.geom} frames {frames} block {block} keep {KEEP} layers {nl} bands {nb}')
c = np.zeros((2, CH), np.float32); tcache = [None] * nl; cache = [np.zeros((nb, 0, 512), np.float32)] * (2 * nl); cache16 = [np.zeros((nb, 0, 512), np.float16)] * (2 * nl)
d1, nan, d2, nz, d3 = [], 0, [], 0.0, []
for b in range(a.chunks):
    c[:, :K] = c[:, block:].copy() if b else 0; c[:, K:] = mix[:, b * block:(b + 1) * block]
    raw = torch.from_numpy(c)[None]
    _, tcache = mm.mem_run(raw, tcache)
    x = cap['x'].numpy(); assert x.shape[1] == frames, x.shape
    ref = outs[0] if a.model == 'deux' else torch.cat([outs[i] for i in sorted(outs)], -1)
    o = f32.run(None, feed(x, [KEEP], cache)); cache = o[1:]
    if a.dump:
        dd = pathlib.Path(a.dump); dd.mkdir(parents=True, exist_ok=True); x.astype(np.float32).tofile(dd / f'x_{b}.f32'); o[0].astype(np.float32).tofile(dd / f'm_{b}.f32')
    d1.append(float(np.abs(o[0] - ref.numpy()).max())); nan += int((~np.isfinite(o[0])).sum())
    e = shipped.run(None, {'x': x})[0]; m0 = f16.run(None, feed(x, [0], empty(np.float16).values()))[0]
    d2.append(float(np.abs(m0 - e).max())); m32 = f32.run(None, feed(x, [0], empty(np.float32).values()))[0]; d3.append((float(np.abs(m32 - e).max()), float(np.abs(m0 - m32).max()), float(np.abs(e - m32).max())))
    if b == 1:  # keep semantics on a non-empty cache
        full = f32.run(None, feed(x, [KEEP], cache))[1:]; n = max(KEEP // 2, 1); part = f32.run(None, feed(x, [n, KEEP], cache))[1:]
        nz = max(float(np.abs(p - fu[:, KEEP - n:KEEP]).max()) for p, fu in zip(part, full)); assert part[0].shape[1] == n
    print(f'chunk {b} fp32 vs torch memory {d1[-1]:.3e} | empty fp16 vs shipped {d2[-1]:.3e} | ref peak {float(np.abs(ref.numpy()).max()):.2f}', flush=True)
r = dict(model=a.model, geom=a.geom, chunks=a.chunks, song=song.name, frames=frames, block=block, keep=KEEP, layers=nl, bands=nb, fp32_vs_torch_memory_max=max(d1), nonfinite_fp32=nan, empty_vs_shipped_max=max(d2), keep_slice_max=nz,
         inputs=[(i.name, i.type, i.shape) for i in f16.get_inputs() if i.name in ('x', 'keep', 'cache_k_0', 'cache_v_%d' % (nl - 1))], outputs=[(o.name, o.type, o.shape) for o in f16.get_outputs() if o.name in ('masks', 'cache_k_out_0', 'cache_v_out_%d' % (nl - 1))])
if a.dump: json.dump(dict(model=a.model, T=frames, F=int(x.shape[-1]), keep=KEEP, nl=nl, nb=nb, chunks=a.chunks, file=str(d / f'{a.model}_segmemkv_fp16.onnx')), open(pathlib.Path(a.dump) / 'meta.json', 'w'))
r['empty_fp32_vs_shipped_max'] = max(t[0] for t in d3); r['empty_fp16_vs_fp32_max'] = max(t[1] for t in d3)
print(json.dumps(r))
if a.out: json.dump(r, open(a.out, 'w'), indent=1)
