# median step/run of a bench json after warm-up. Usage: python3 -I gap_med.py f.json [skip=8]
import json,sys,statistics as s
d=json.load(open(sys.argv[1]));k=int(sys.argv[2]) if len(sys.argv)>2 else 8
st=d['steps'][k:]
print(d['ua'].split(' ')[-2], 'run p50 %.1f step p50 %.1f n=%d'%(s.median(x['run'] for x in st),s.median(x['step'] for x in st),len(st)))
