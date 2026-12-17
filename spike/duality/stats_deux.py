"""Paired stats for deux: python3 spike/duality/stats_deux.py (stdlib). Writes results/stats_deux.json. Same CI as stats.py (t df=n-1, 49 -> 2.0106)."""
import json, pathlib, statistics as st, math
R = pathlib.Path(__file__).resolve().parent / 'results'
BASE = '/Users/sriv/Space/progress/All-Mixer/kim2-finetune-results/kim2_baseline.json'
def ci(d):
    n = len(d); assert n == 49, n; m = st.mean(d); h = 2.0106 * st.stdev(d) / math.sqrt(n); return dict(mean=m, lo=m - h, hi=m + h)
kim = {'long': json.load(open(R / 'long_kim2.json'))['sdr'], 'short': {r['clip']: r['base'] for r in json.load(open(BASE))['rows'] if r['T'] == 96}}
k = {m: json.load(open(R / f'{m}_deux.json'))['sdr'] for m in ('long', 'short')}
names = sorted(set(k['long']) & set(k['short']) & set(kim['long']) & set(kim['short']))
out = {'n': len(names)}
for m in ('long', 'short'):
    x = [k[m][n] for n in names]; out[m] = dict(mean=st.mean(x), median=st.median(x), kim2_mean=st.mean(kim[m][n] for n in names), delta_vs_kim2=ci([a - kim[m][n] for a, n in zip(x, names)]))
out['long_minus_short'] = ci([k['long'][n] - k['short'][n] for n in names])
json.dump(out, open(R / 'stats_deux.json', 'w'), indent=1); print(json.dumps(out, indent=1))
