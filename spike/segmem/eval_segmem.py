"""Streaming vocal-SDR eval of the Duality teacher with look-back / segment memory (see segmem.py). Resumable: songs already in --out are skipped.
  .venv/bin/python -I spike/segmem/eval_segmem.py --mode A|B|C|D [--limit N] [--device cuda|mps|cpu] --out spike/segmem/results/A.json
Full eval per mode: drop --limit. Paired comparison to A: same song keys in the A/B/C/D JSONs, per-song 'sdr' (use segmem.ci on the diffs)."""
import argparse, json, pathlib, sys, time
import numpy as np, torch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / 'duality_ft'))
import segmem as S

def return_app(a, S, core, dev, items, res, out):
    sa, sd = S.Stepper(core, 'A', dev), S.Stepper(core, 'D', dev); bad = 0
    for i, (name, mix, voc) in enumerate(S.clips(items, a.root)):
        if a.limit and i >= a.limit: break
        if (voc ** 2).sum() < 1e-6: print('skip silent', name); continue
        if name in res['per_song']: continue
        r = {}
        for m, st in (('A', sa), ('D', sd)):
            st.reset(); st.times = []; t0 = time.time(); est = S.stream(st, mix, 0)
            nb = int((~np.isfinite(est)).sum()); bad += nb
            r[m] = float(S.sdr(voc, est)); r[m + '_nonfinite'] = nb; r[m + '_wall_s'] = time.time() - t0; r[m + '_step_ms_median'] = float(np.median(st.times) * 1e3); r['chunks'] = len(st.times)
        r['delta'] = r['D'] - r['A']; res['per_song'][name] = r
        print(f'{name:44s} today {r["A"]:8.4f} cached {r["D"]:8.4f} d {r["delta"]:+.4f} ({r["A_wall_s"] + r["D_wall_s"]:.0f}s, nonfinite {r["A_nonfinite"]}/{r["D_nonfinite"]})', flush=True)
        json.dump(res, open(out, 'w'), indent=1)
    ps = [v for v in res['per_song'].values() if np.isfinite([v['A'], v['D']]).all()]
    A = np.array([v['A'] for v in ps]); D = np.array([v['D'] for v in ps]); d = D - A; lo, hi = S.ci(d)
    n = len(d); se = d.std(ddof=1) / np.sqrt(n); tcrit = __import__('scipy.stats', fromlist=['t']).t.ppf(0.975, n - 1) if n > 1 else float('nan')
    res['summary'] = dict(n=n, today_mean=float(A.mean()), today_median=float(np.median(A)), cached_mean=float(D.mean()), cached_median=float(np.median(D)), delta_mean=float(d.mean()), boot_ci=[lo, hi], t_ci=[float(d.mean() - tcrit * se), float(d.mean() + tcrit * se)], wins=int((d > 0).sum()), losses=int((d < 0).sum()), ties=int((d == 0).sum()), nonfinite_total=sum(v['A_nonfinite'] + v['D_nonfinite'] for v in res['per_song'].values()))
    json.dump(res, open(out, 'w'), indent=1); print('SUMMARY', json.dumps(res['summary'])); sys.exit(0)


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--mode', choices='ABCD')
    ap.add_argument('--app', action='store_true', help='paired A (today) vs D (cached) at the app 3 s plan: 166 frames, block 63488, overlap 8832, cache 144 frames; --out is one JSON with both modes per song'); ap.add_argument('--fr', type=int, default=166); ap.add_argument('--block', type=int, default=63488, help='with --app: frames and block of the plan (default the 3 s plan; 5 s: --fr 267 --block 108032 = planRof frames/block, 2.45 s)'); ap.add_argument('--limit', type=int); ap.add_argument('--out', required=True)
    ap.add_argument('--ckpt', help='torch checkpoint (e.g. a fine-tuned best_sdr.pt) loaded over the teacher via eval_duality.load_ckpt; default the teacher'); ap.add_argument('--device', default='cuda' if torch.cuda.is_available() else 'cpu')
    ap.add_argument('--set', default=str(S.HERE.parent / 'finetune/eval_set.json')); ap.add_argument('--root')
    a = ap.parse_args(); assert a.app or a.mode, '--mode or --app'; dev = torch.device(a.device)
    if a.app:
        S.FR, S.BLOCK, S.OV = a.fr, a.block, 8832; S.CHUNK = (S.FR - 1) * S.HOP; S.LC = -(-S.BLOCK // S.HOP)  # segmem functions read these module globals at call time
        assert (a.fr, a.block) != (166, 63488) or (S.CHUNK, S.LC) == (72765, 144); assert S.CHUNK - S.BLOCK > S.OV, 'chunk too short'
    out = pathlib.Path(a.out); out.parent.mkdir(parents=True, exist_ok=True)
    res = json.load(open(out)) if out.exists() else dict(mode='app' if a.app else a.mode, device=str(dev), per_song={})
    core = S.dt.load(dev); core = __import__('eval_duality').load_ckpt(core, a.ckpt) if a.ckpt else core.eval(); items = json.load(open(a.set))
    if a.app: return_app(a, S, core, dev, items, res, out)
    st = S.Stepper(core, a.mode, dev)
    for i, (name, mix, voc) in enumerate(S.clips(items, a.root)):
        if a.limit and i >= a.limit: break
        if (voc ** 2).sum() < 1e-6: print('skip silent', name); continue
        if name in res['per_song']: continue
        st.reset(); st.times = []; t0 = time.time()
        est = S.stream(st, mix, S.LB[a.mode]); s = float(S.sdr(voc, est))
        res['per_song'][name] = dict(sdr=s, wall_s=time.time() - t0, chunks=len(st.times), step_ms_median=float(np.median(st.times) * 1e3))
        print(f'{a.mode} {name:44s} sdr {s:8.4f} ({time.time() - t0:.1f}s, {len(st.times)} chunks, median {np.median(st.times) * 1e3:.0f} ms)', flush=True)
        json.dump(res, open(out, 'w'), indent=1)
    v = np.array([x['sdr'] for x in res['per_song'].values()])
    if len(v): print(f'mode {a.mode} mean SDR {v.mean():.4f} n={len(v)} wall {sum(x["wall_s"] for x in res["per_song"].values()):.0f}s')
