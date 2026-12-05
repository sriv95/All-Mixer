"""Summarise one launch: p50 of warm-up steps 3-8 (the 6 timed live steps) and of later steps 9+ (bench-style), plus step 7 and the max.
  python3 gap_sum.py bench <bench.json>      python3 gap_sum.py live <prof-flag1.jsonl>   (only records with frames == 112, first 8 = first warm-up attempt)"""
import json, statistics as st, sys
kind, path = sys.argv[1], sys.argv[2]
if kind == 'bench':
    steps = [s['step'] for s in json.load(open(path))['steps']]
else:
    steps = [r['model_step'] for r in map(json.loads, open(path).read().split('\n')[:-1]) if r.get('frames') == 112]
w, rest = steps[2:8], steps[8:]
f = lambda a: f'p50 {st.median(a):.0f} min {min(a):.0f} max {max(a):.0f}' if a else '-'
print(f'{kind} n={len(steps)} steps1-8: {" ".join(f"{x:.0f}" for x in steps[:8])} | warm 3-8: {f(w)} | 9+: {f(rest)}')
