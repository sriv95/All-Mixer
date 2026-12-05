"""Summarize keep_sweep.sh output. Usage: python3 -I keep_sweep_sum.py <sweepdir> <out.json>
Per launch: baseMs (READY record when accepted, else the 'a step takes N ms' refusal text, rounded), accepted flag, model step ms (median
of prof-record model_run spans where present)."""
import glob, json, os, re, statistics as st, sys
d, out = sys.argv[1], sys.argv[2]
res = {}
for f in sorted(glob.glob(os.path.join(d, '*-*.out'))):
    cfg, i = os.path.basename(f)[:-4].rsplit('-', 1)
    t = open(f, errors='replace').read()
    m = re.search(r'READY (\{.*\})', t)
    r = {'launch': int(i), 'accepted': False, 'baseMs': None, 'step_p50': None}
    if m:
        j = json.loads(m.group(1)); r.update(accepted=True, baseMs=j['baseMs'], step_p50=j['p50'], frames=j['frames'])
    else:
        s = re.search(r'a step takes (\d+) ms', t)
        if s: r['baseMs'] = float(s.group(1))
    runs = []
    p = os.path.join(d, f'{cfg}-{i}', 'prof-flag%s.jsonl' % ('0' if cfg == 'off' else '1'))
    if os.path.exists(p):
        for line in open(p):
            if line.strip():
                o = json.loads(line)
                if o.get('frames') == 112 and 'model_run' in o: runs.append(o['model_run'])
    r['n_prof'] = len(runs)
    r['model_step_112_median'] = st.median(runs) if runs else None
    res.setdefault(cfg, []).append(r)
summ = {}
for c, rs in res.items():
    b = [r['baseMs'] for r in rs if r['baseMs'] is not None]
    ms = [r['model_step_112_median'] for r in rs if r['model_step_112_median'] is not None]
    summ[c] = {'model_step_112_median': st.median(ms) if ms else None, 'n': len(rs), 'accepted': sum(r['accepted'] for r in rs), 'baseMs_min': min(b, default=None), 'baseMs_median': st.median(b) if b else None, 'baseMs_max': max(b, default=None)}
    print(c, summ[c])
json.dump({'summary': summ, 'launches': res}, open(out, 'w'), indent=1)
