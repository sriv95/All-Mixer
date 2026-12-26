"""Paired statistics and the GO rule for eval_guitar_gap.py. Reads only its JSON.
  .venv/bin/python -I spike/segmem/stats_guitar_gap.py spike/segmem/results/guitar_gap.json spike/segmem/results/guitar_gap_stats.json
Gaps are per song, in dB, signed so that positive means long is better. 10000 paired bootstrap resamples, seed 0. Rules: RESULTS.md."""
import json, pathlib, sys
import numpy as np

# measure -> (field, sign: +1 higher is better, -1 lower is better)
MEASURES = dict(P1_leak=('leak_db', -1), P2_sdr_vs_sw=('sdr_vs_sw', 1))
NOGO_UPPER = dict(P1_leak=0.5, P2_sdr_vs_sw=0.3)


def boot(d):
    rng = np.random.default_rng(0)
    b = d[rng.integers(0, len(d), (10000, len(d)))].mean(1)
    pct = lambda lo: [float(np.percentile(b, lo)), float(np.percentile(b, 100 - lo))]
    return dict(n=len(d), mean=float(d.mean()), ci95=pct(2.5), ci975=pct(1.25), better=int((d > 0).sum()), worse=int((d < 0).sum()))


def verdict(main):  # main: measure -> long-minus-app result
    lo = {k: v['ci975'][0] for k, v in main.items()}
    hi = {k: v['ci975'][1] for k, v in main.items()}
    if any(lo[k] > 0 for k in main) and not any(hi[k] < 0 for k in main):
        return 'GO'
    if all(hi[k] < NOGO_UPPER[k] for k in main) and not (any(lo[k] > 0 for k in main) and any(hi[k] < 0 for k in main)):
        return 'NO-GO'
    return 'INCONCLUSIVE'


def main():
    res = json.load(open(sys.argv[1]))
    songs = sorted(res['per_song'])
    col = lambda c, f: np.array([res['per_song'][s]['cond'][c][f] for s in songs])
    out = dict(n_songs=len(songs), skipped={k: v['sw_level_db'] for k, v in res['skipped'].items()}, settings=res['settings'], means={}, gaps={})
    for c in ('short', 'app', 'long'):
        out['means'][c] = {f: float(col(c, f).mean()) for f in ('leak_db', 'leak', 'vocals', 'other', 'resid', 'level_db', 'sdr_vs_sw', 'nonfinite')}
    for ref in ('app', 'short'):
        for m, (f, sign) in MEASURES.items():
            d = sign * (col('long', f) - col(ref, f))
            assert np.isfinite(d).all(), (m, ref)
            out['gaps'][f'{m}_long_minus_{ref}'] = boot(d)
    out['self_agreement_sdr_vs_long (agreement, favours long by construction)'] = {c: float(col(c, 'self_sdr').mean()) for c in ('app', 'short')}
    out['songs_with_zero_padding'] = [s for s in songs if any(res['per_song'][s]['zero_padded'].values())]
    out['verdict'] = verdict({m: out['gaps'][f'{m}_long_minus_app'] for m in MEASURES})
    if len(sys.argv) > 2:
        pathlib.Path(sys.argv[2]).write_text(json.dumps(out, indent=1))
    print(json.dumps(out, indent=1))
    print('VERDICT', out['verdict'])


if __name__ == '__main__':
    main()
