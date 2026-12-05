# Summary for ab_warmup.sh: per (delay, arm) acceptance, baseMs and median warm-up model_total (ms).
# Usage: python3 spike/segmem/ab_warmup_sum.py <out-dir>
import re,glob,os,statistics as st,sys,json
d=sys.argv[1]; rows={}
for f in sorted(glob.glob(d+'/D*-R*-*.out')):
    k=os.path.basename(f)[:-4]; D,R,arm=k.split('-'); t=open(f).read()
    recs={}
    for m in re.finditer(r'\[prof\] (\{.*?\})\n',t):
        try:r=json.loads(m.group(1)); recs[r['i']]=r
        except: pass
    mt=[r['model_total'] for i,r in sorted(recs.items()) if i<=8 and 'model_total' in r]
    rd=re.search(r'READY (\{.*\}|null)',t); rd=None if not rd or rd.group(1)=='null' else json.loads(rd.group(1))
    note=re.search(r'a step takes (\d+) ms',t)
    base=rd['baseMs'] if rd else (float(note.group(1)) if note else None)
    rows.setdefault((D,arm),[]).append(dict(base=base,acc=bool(rd),model=st.median(mt) if mt else None,n=len(mt)))
def s(a): a=[x for x in a if x is not None]; return f"{st.median(a):.1f} [{min(a):.1f}-{max(a):.1f}]" if a else '-'
for k,v in sorted(rows.items()):
    print(k,'n',len(v),'accepted',sum(x['acc'] for x in v),'baseMs',s([x['base'] for x in v]),'model ms',s([x['model'] for x in v]),[x['base'] for x in v])
