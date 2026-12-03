# Summarize live_prof.mjs output: python3 prof_live_sum.py <dir with r*f*/prof-flag*.jsonl>. Per flag: median/max per span over timed steps.
# Records 1-2 of each run are the skipped warm-up steps (first/second), 3-8 are the 6 timed samples that make baseMs.
import json, glob, statistics as st, sys
d = sys.argv[1]
for flag in ('0', '1'):
    rows = {'first': [], 'second': [], 'timed': []}
    for f in sorted(glob.glob(f'{d}/r*f{flag}/prof-flag{flag}.jsonl')):
        for ln in open(f):
            r = json.loads(ln); i = r['i']
            rows['first' if i == 1 else 'second' if i == 2 else 'timed'].append(r)
    keys = ['step', 'model_total', 'model_feeds', 'model_run', 'model_getdata', 'prep', 'stft_fft', 'stft_pack', 'mask_apply_acc', 'mask_apply_ola', 'istft_fft', 'crossfade']
    print(f'flag {flag} ({"cached" if flag == "1" else "today"}): runs {len(rows["first"])}, timed n={len(rows["timed"])}')
    for g in ('timed', 'first', 'second'):
        R = rows[g]
        if not R: continue
        print(f'  {g}: ' + ' '.join(f'{k}={st.median(r.get(k, 0) for r in R):.1f}/{max(r.get(k, 0) for r in R):.1f}' for k in keys))
    T = rows['timed']
    if T:
        oth = [r['step'] - r['model_total'] - sum(r.get(k, 0) for k in ('prep', 'stft_fft', 'stft_pack', 'mask_apply_acc', 'mask_apply_ola', 'istft_fft', 'crossfade')) for r in T]
        print(f'  unaccounted step-sum median/max {st.median(oth):.1f}/{max(oth):.1f}; JS total (step-model) median {st.median(r["step"]-r["model_total"] for r in T):.1f} max {max(r["step"]-r["model_total"] for r in T):.1f}')
        # run max: per run, the max of 6 timed steps (what p90 sees), with the step and phase that caused it
        for f in sorted(glob.glob(f'{d}/r*f{flag}/prof-flag{flag}.jsonl')):
            rs = [json.loads(l) for l in open(f)][2:]
            m = max(rs, key=lambda r: r['step']); 
            print('   ', f.split('/')[-2], 'steps', [round(r['step']) for r in rs], 'max@i', m['i'], 'model', round(m['model_total']), 'js', round(m['step'] - m['model_total'], 1))
