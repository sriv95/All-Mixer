"""Per-chunk cost per mode: median torch step time (device synced, 3 warmup chunks dropped, >=20 timed chunks over the first songs), FLOP per chunk (torch FlopCounterMode, cpu, steady-state chunk), mode D cache MB.
  .venv/bin/python -I spike/segmem/bench.py [--device mps|cpu] [--songs 2] [--modes ABCD]"""
import argparse, json, pathlib, sys
import numpy as np, torch
from torch.utils.flop_counter import FlopCounterMode

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import segmem as S

ap = argparse.ArgumentParser(); ap.add_argument('--device', default='cpu'); ap.add_argument('--songs', type=int, default=2); ap.add_argument('--modes', default='ABCD'); ap.add_argument('--out')
ap.add_argument('--model', choices=['duality', 'deux', 'sw'], default='duality', help='deux / sw: modes A (stock) and D (memory) only, app geometry (--fr/--block; defaults 3 s plan: 166 or sw 143 frames, block 63488; 5 s: --fr 267 --block 108032, sw --fr 230)')
ap.add_argument('--fr', type=int); ap.add_argument('--block', type=int, default=63488); ap.add_argument('--reps', type=int, default=1, help='deux/sw: alternate A, D this many times; step ms = median of the per-rep medians (+ range)')
a = ap.parse_args(); dev = torch.device(a.device)
if a.model != 'duality':
    import models as M; from itertools import islice
    S.set_geometry(M.HOPS[a.model], a.fr or (143 if a.model == 'sw' else 166), a.block)
    mm, cpu = M.MemModel(a.model, dev), M.MemModel(a.model, torch.device('cpu'))
    items = json.load(open(S.HERE.parent / 'finetune/eval_set.json')); songs = [m for _, m, _ in islice(S.clips(items, None), a.songs)]
    x = torch.from_numpy(songs[0][:, 44100:44100 + S.CHUNK].copy())[None]; res = dict(model=a.model, device=str(dev), hop=S.HOP, frames=S.FR, block=S.BLOCK, chunk=S.CHUNK, lc=S.LC, loadavg=list(__import__('os').getloadavg()), reps=a.reps, songs=a.songs, warmup_dropped=3)
    for mode in 'AD':  # FLOP per chunk, cpu, steady state (D: second call with the cache)
        fc = FlopCounterMode(display=False)
        if mode == 'A':
            with fc: cpu.plain_run(x)
        else:
            _, cache = cpu.mem_run(x, None)
            with fc: cpu.mem_run(x, cache)
        res[mode] = dict(gflop_chunk=fc.get_total_flops() / 1e9, cache_mb=sum(c.numel() * 4 for c in cache) / 1e6 if mode == 'D' else 0, rep_medians_ms=[], all_ms=[])
    sts = {m: S.Stepper(mm, m, dev) for m in 'AD'}
    for rep in range(a.reps):
        for mode in 'AD':
            for m in songs:
                st = sts[mode]; st.reset(); st.times = []; S.stream(st, m, 0); t = np.array(st.times[3:]) * 1e3  # reset between songs; drop the first 3 chunks (warmup, no cache)
                res[mode]['all_ms'] += t.tolist()
            res[mode]['rep_medians_ms'].append(float(np.median(res[mode]['all_ms'][-len(t) * len(songs):])))
    for mode in 'AD':
        r = res[mode]; r['step_ms_median'] = float(np.median(r['rep_medians_ms'])); r['step_ms_range_of_rep_medians'] = [min(r['rep_medians_ms']), max(r['rep_medians_ms'])]; r['timed_chunks'] = len(r['all_ms']); r.pop('all_ms')
        print(f'{a.model} {a.device} fr {S.FR} block {S.BLOCK} mode {mode}: step median {r["step_ms_median"]:.0f} ms (rep medians {[round(x) for x in r["rep_medians_ms"]]}) GFLOP/chunk {r["gflop_chunk"]:.1f} cacheMB {r["cache_mb"]:.1f}', flush=True)
    if a.out: json.dump(res, open(a.out, 'w'), indent=1)
    sys.exit(0)
core = S.dt.load(dev).eval(); items = json.load(open(S.HERE.parent / 'finetune/eval_set.json'))
songs = [m for _, m, _ in list(__import__('itertools').islice(S.clips(items, None), a.songs))]
cpu = S.dt.load(torch.device('cpu')).eval()
x0 = torch.from_numpy(songs[0][:, 441 * 100:441 * 100 + S.CHUNK + 44100].copy())
res = {}
for mode in a.modes:
    st = S.Stepper(core, mode, dev); lb = S.LB[mode]
    for m in songs: st.reset(); S.stream(st, m, lb)  # reset between songs: the cache never crosses a song
    t = np.array(st.times)  # all chunks; drop the first 3 of the run as warmup
    t = t[3:]
    n = lb + S.CHUNK; x = x0[:, 44100 - lb:44100 - lb + n][None] if lb else x0[:, :S.CHUNK][None]
    fc = FlopCounterMode(display=False)
    with fc:
        if mode == 'D':
            _, cache = S.vocals_mem(cpu, x, [None] * 6); S.vocals_mem(cpu, x, cache)
        else:
            S.vocals_plain(cpu, x)
    fl = fc.get_total_flops() / (2 if mode == 'D' else 1)  # D: second call (with cache) only is wanted; first call = A + tiny extra, so halve is wrong, fixed below
    if mode == 'D':
        f1 = FlopCounterMode(display=False)
        with f1: S.vocals_mem(cpu, x, cache)
        fl = f1.get_total_flops()
    mb = sum(c.numel() * 4 for c in cache) / 1e6 if mode == 'D' else 0
    print(f'mode {mode} device {dev} timed chunks {len(t)} step median {np.median(t) * 1e3:.1f} ms (min {t.min() * 1e3:.1f}, max {t.max() * 1e3:.1f}) GFLOP/chunk {fl / 1e9:.1f} cacheMB {mb:.1f}', flush=True)
    res[mode] = dict(device=str(dev), timed_chunks=len(t), step_ms_median=float(np.median(t) * 1e3), step_ms_min=float(t.min() * 1e3), step_ms_max=float(t.max() * 1e3), gflop_chunk=fl / 1e9, cache_mb=mb, warmup_dropped=3, songs=a.songs)
    if a.out: json.dump(res, open(a.out, 'w'), indent=1)
