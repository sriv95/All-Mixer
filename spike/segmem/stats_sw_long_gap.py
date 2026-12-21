"""Paired bootstrap stats for sw long vs app 3 s / 5 s (memory off): python3 spike/segmem/stats_sw_long_gap.py -> results/sw_long_gap_stats.json
Per stem, songs with a nonfinite SDR in either mode are dropped. delta = long - short, 95% CI = percentile bootstrap, 10000 resamples, seed 0. GO: instrumental long-3s mean >= 0.5 and CI lower > 0."""
import json, pathlib, numpy as np
R = pathlib.Path(__file__).resolve().parent / 'results'
D = {m: json.load(open(R / f'sw_long_gap_{m}.json')) for m in ('long', '3s', '5s')}
TG = ['instrumental', 'vocals', 'drums', 'bass']
names = sorted(set.intersection(*[set(d['per_song']) for d in D.values()]))
out = dict(n_songs=len(names), device={m: d['device'] for m, d in D.items()}, means={}, deltas={})
for t in TG:
    for m in D:
        v = np.array([D[m]['per_song'][n][t] for n in names]); out['means'][f'{t}_{m}'] = dict(n=int(np.isfinite(v).sum()), mean=float(v[np.isfinite(v)].mean()))
    for s in ('3s', '5s'):
        d = np.array([D['long']['per_song'][n][t] - D[s]['per_song'][n][t] for n in names]); d = d[np.isfinite(d)]
        rng = np.random.default_rng(0); b = d[rng.integers(0, len(d), (10000, len(d)))].mean(1)
        out['deltas'][f'{t}_long_minus_{s}'] = dict(n=len(d), mean=float(d.mean()), ci95=[float(np.percentile(b, 2.5)), float(np.percentile(b, 97.5))], wins=int((d > 0).sum()), losses=int((d < 0).sum()))
g = out['deltas']['instrumental_long_minus_3s']; out['GO'] = bool(g['mean'] >= 0.5 and g['ci95'][0] > 0)
out['deux_reference_long_minus_short'] = 2.626
json.dump(out, open(R / 'sw_long_gap_stats.json', 'w'), indent=1); print(json.dumps(out, indent=1))
