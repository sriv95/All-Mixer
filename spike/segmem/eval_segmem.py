"""Streaming vocal-SDR eval of the Duality teacher with look-back / segment memory (see segmem.py). Resumable: songs already in --out are skipped.
  .venv/bin/python -I spike/segmem/eval_segmem.py --mode A|B|C|D [--limit N] [--device cuda|mps|cpu] --out spike/segmem/results/A.json
Full eval per mode: drop --limit. Paired comparison to A: same song keys in the A/B/C/D JSONs, per-song 'sdr' (use segmem.ci on the diffs)."""
import argparse, json, pathlib, sys, time
import numpy as np, torch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import segmem as S

if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--mode', required=True, choices='ABCD'); ap.add_argument('--limit', type=int); ap.add_argument('--out', required=True)
    ap.add_argument('--device', default='cuda' if torch.cuda.is_available() else 'cpu')
    ap.add_argument('--set', default=str(S.HERE.parent / 'finetune/eval_set.json')); ap.add_argument('--root')
    a = ap.parse_args(); dev = torch.device(a.device)
    out = pathlib.Path(a.out); out.parent.mkdir(parents=True, exist_ok=True)
    res = json.load(open(out)) if out.exists() else dict(mode=a.mode, device=str(dev), per_song={})
    core = S.dt.load(dev).eval(); st = S.Stepper(core, a.mode, dev); items = json.load(open(a.set))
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
