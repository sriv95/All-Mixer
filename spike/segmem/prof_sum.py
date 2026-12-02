"""Summarise prof_console.log from bench_prof.mjs MODE=prof: GPU kernel time (cat Api) per op type, per model, per run (first SKIP runs = warm-up dropped).
  python3 spike/segmem/prof_sum.py <dir> [skip=4] [top=14]"""
import sys, json, re, collections
d = sys.argv[1]; skip = int(sys.argv[2]) if len(sys.argv) > 2 else 4; top = int(sys.argv[3]) if len(sys.argv) > 3 else 14
seg = None; ev = {'today': [], 'kv': []}
for line in open(d + '/prof_console.log'):
    line = line.strip()
    if line.startswith('@@'):
        seg = {'@@ today-end': 'today', '@@ kv-end': 'kv'}.get(line)
        continue
    # events printed before the marker of their session? markers are logged before endProfiling, so seg is set right
    if seg and line.startswith('{"cat" : "Api"'):
        try: ev[seg].append(json.loads(line.rstrip(',')))
        except Exception: pass
res = {}
for m, es in ev.items():
    es.sort(key=lambda e: e['ts'])
    runs = []; 
    for e in es:
        if e['name'].startswith('graph_input_cast0&') or not runs: runs.append([])
        runs[-1].append(e)
    runs = runs[skip:]
    n = len(runs); tot = collections.Counter(); cnt = collections.Counter(); prog = collections.Counter()
    for r in runs:
        for e in r:
            nm, op, pg = (e['name'].split('&') + ['', ''])[:3]
            tot[op] += e['dur']; cnt[op] += 1; prog[pg] += e['dur']
    res[m] = (n, tot, cnt, prog)
    print(f'== {m}: runs {n}, kernels/run {sum(cnt.values())/max(n,1):.0f}, GPU ms/run {sum(tot.values())/max(n,1)/1000:.1f}')
    for op, v in tot.most_common(top): print(f'  {op:22s} {v/n/1000:8.2f} ms/run  {cnt[op]/n:6.0f} kernels  {100*v/sum(tot.values()):5.1f}%')
a, b = res['today'], res['kv']
print('== diff kv - today (ms/run)')
for op in sorted(set(a[1]) | set(b[1]), key=lambda o: -abs(b[1][o]/b[0] - a[1][o]/a[0]))[:top]:
    print(f'  {op:22s} {(b[1][op]/b[0]-a[1][op]/a[0])/1000:+8.2f} ms  kernels {(b[2][op]/b[0]-a[2][op]/a[0]):+.0f}')
