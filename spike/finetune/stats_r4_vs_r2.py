"""Paired r4 vs r2 (shipped mdx.onnx) per song: python3 spike/finetune/stats_r4_vs_r2.py <r2_results_dir> <r4_dir> <out.json> (stdlib).
Same CI as spike/duality/stats_mdx.py ci() (lines 5-6 on chore/long-chunk-eval): mean +- t(df=48)=2.0106 * stdev/sqrt(n); n must be 49.
Reads r2 short_mdx_r2_t64.json / long_mdx_r2.json and r4 short_mdx_r4_t64.json / long_mdx_r4.json. Pass: 64f lo > 0, 256f lo > -0.1, 0 NaN."""
import json, sys, pathlib, statistics as st, math
r2d, r4d, out = map(pathlib.Path, sys.argv[1:4])
def ci(d):
    n = len(d); assert n == 49, n; m = st.mean(d); h = 2.0106 * st.stdev(d) / math.sqrt(n); return dict(mean=m, lo=m - h, hi=m + h)
res = {}
for k, f2, f4 in (('64', 'short_mdx_r2_t64.json', 'short_mdx_r4_t64.json'), ('256', 'long_mdx_r2.json', 'long_mdx_r4.json')):
    a, b = json.load(open(r2d / f2)), json.load(open(r4d / f4))
    names = sorted(set(a['sdr']) & set(b['sdr']))
    d = [b['sdr'][n] - a['sdr'][n] for n in names]
    res[k] = dict(n=len(names), r2_mean=st.mean(a['sdr'][n] for n in names), r4_mean=st.mean(b['sdr'][n] for n in names),
                  r4_minus_r2=ci(d), nan_steps_r4=b['plan']['nan_steps'], nan_scores=sum(math.isnan(x) for x in d))
res['pass'] = res['64']['r4_minus_r2']['lo'] > 0 and res['256']['r4_minus_r2']['lo'] > -0.1 and all(res[k]['nan_steps_r4'] == 0 and res[k]['nan_scores'] == 0 for k in ('64', '256'))
json.dump(res, open(out, 'w'), indent=1); print(json.dumps(res, indent=1))
