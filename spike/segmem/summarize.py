"""Write RESULTS.md from results/{A,B,C,D}.json (eval_segmem.py), bench.json (bench.py --out) and parity.json (parity.py --out).
  .venv/bin/python -I spike/segmem/summarize.py [--dir spike/segmem/results] [--prefix smoke_] [--out spike/segmem/RESULTS.md]"""
import argparse, json, pathlib, sys
import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import segmem as S

HERE = pathlib.Path(__file__).resolve().parent
ap = argparse.ArgumentParser()
ap.add_argument('--dir', default=str(HERE / 'results')); ap.add_argument('--prefix', default=''); ap.add_argument('--out', default=str(HERE / 'RESULTS.md'))
ap.add_argument('--bench'); ap.add_argument('--parity')
a = ap.parse_args(); d = pathlib.Path(a.dir)
R = {m: json.load(open(d / f'{a.prefix}{m}.json')) for m in 'ABCD' if (d / f'{a.prefix}{m}.json').exists()}
bench = json.load(open(a.bench or d / 'bench.json')) if (pathlib.Path(a.bench) if a.bench else d / 'bench.json').exists() else {}
par = json.load(open(a.parity or d / 'parity.json')) if (pathlib.Path(a.parity) if a.parity else d / 'parity.json').exists() else None
names = [n for n in R['A']['per_song'] if all(n in r['per_song'] for r in R.values())]
sd = {m: np.array([R[m]['per_song'][n]['sdr'] for n in names]) for m in R}
LABEL = {'A': 'A baseline', 'B': 'B look-back 0.5 s', 'C': 'C look-back 1.0 s', 'D': 'D segment memory'}
rows = []
for m in R:
    if m == 'A': delta = 'ref'
    else:
        x = sd[m] - sd['A']; lo, hi = S.ci(x); delta = f'{x.mean():+.3f} [{lo:+.3f}, {hi:+.3f}]'
    b = bench.get(m)
    cost = f"{b['step_ms_median']:.0f} ms (n={b['timed_chunks']}, range {b['step_ms_min']:.0f}-{b['step_ms_max']:.0f}) / {b['gflop_chunk']:.0f} GFLOP" if b else 'n/a'
    rows.append(f'| {LABEL[m]} | {sd[m].mean():.3f} | {np.median(sd[m]):.3f} | {delta} | {cost} |')
dev = ', '.join(sorted({r['device'] for r in R.values()}))
pl = (f"D with an empty cache vs A, same real chunk, fp32, device {par['device']}: max abs diff {max(par['d_none_vs_a'], par['d_empty_tensor_vs_a']):.1e} "
      f"(cache=None {par['d_none_vs_a']:.1e}, empty tensor {par['d_empty_tensor_vs_a']:.1e}); threshold {par['threshold']:.0e}: "
      f"{'PASS' if max(par['d_none_vs_a'], par['d_empty_tensor_vs_a']) < par['threshold'] else 'FAIL'}.") if par else 'Parity not run.'
cm = bench.get('D', {}).get('cache_mb')
txt = f"""# Segment-memory spike results

Verdict: see the table; a delta whose 95% CI contains 0 is no measurable difference.

## Setup
- Model: Duality teacher `duality_v1.ckpt` (spike/duality_ft/duality_torch.py), torch fp32, device {dev}. No r1 (fine-tuned) checkpoint exists, so nothing here says how memory behaves on a fine-tuned model.
- Geometry as eval_duality.py: 175 frames, block 67456, overlap 8832, chunk 76734 samples; chunking and crossfade as the app port (same `stream`), so numbers compare with earlier Duality evals.
- Data: {len(names)} MUSDB18-HQ test songs, 30 s windows (spike/finetune/eval_set.json); silent-vocal songs skipped. SDR code and `ci()` (2000 paired bootstrap resamples, seed 0) from spike/finetune/eval_kara2_ft.py. Delta = mean of per-song (mode - A) with 95% CI.

## Results (vocal SDR, dB)
| mode | SDR mean | SDR median | delta vs A [95% CI] | step cost per chunk (median ms, device / GFLOP, cpu count) |
|---|---|---|---|---|
{chr(10).join(rows)}

## Parity
{pl}

## Mode D cache
- Per time-transformer layer, the layer-input hidden states of the previous chunk's first Lc = 153 frames (the frames before current frame 0, which is previous-chunk sample 67456 = frame 152.96). Keys and values come from [cache | current]; RoPE uses relative positions, continuing from the cache.
- The cache is 17 samples (0.039 frame) misaligned: cache frame 152 sits at 67032 while the ideal frame 153 is at 67473.
- Extra memory: {f'{cm:.1f} MB (measured)' if cm else '84.6 MB (from the formula, bench not run)'}; formula = layers x bands x Lc x dim x 4 bytes = 6 x 60 x 153 x 384 x 4 B = 84.6 MB.

## Notes
- planRof in the app with the current MARGIN 1.3 gives 166 frames / block 63488, not 175. The spike keeps 175 to stay comparable; the geometry gap is untested here.
- Timing: {'one run per mode' if bench else 'no timing'}, bench.py times the model step only (device synced, first 3 chunks dropped as warmup, first {bench.get('A', {}).get('songs', '?')} songs, songs reset between). The machine was not idle (other jobs running, load average ~9-10 on 8 cores at start, not controlled), so ms are noisy and modes ran in sequence, not interleaved; read ratios, not absolutes. GFLOP is counted on cpu with torch FlopCounterMode for a steady-state chunk (D: the call with a cache).
"""
pathlib.Path(a.out).write_text(txt); print(f'wrote {a.out} ({len(names)} songs, modes {"".join(R)})')
