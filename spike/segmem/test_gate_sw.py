"""sw gate: verdict rules on synthetic arrays, instrumental = mix - vocals, and a 1-song short-slice smoke of gate_sw (shipped sw as base and candidate, delta ~ 0).
Run: .venv/bin/python -I spike/segmem/test_gate_sw.py   (smoke needs the sw weights: MODELS_CACHE or <main checkout>/.cache/models; SW_SMOKE=0 skips it)"""
import json, os, pathlib, sys, tempfile, types
import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parent / 'duality_ft'))
import gate_verdict as G

rng = np.random.default_rng(0); N = 40


def cell(di=0.5, dv=0.5, dd=0.0, db=0.0, noise=0.1):  # per-target paired arrays: cand = base + delta + noise
    base = {t: list(rng.normal(8, 2, N)) for t in G.TARGETS_SW}
    d = dict(instrumental=di, vocals=dv, drums=dd, bass=db)
    return dict(songs=[str(i) for i in range(N)], base=base, cand={t: [b + d[t] + rng.normal(0, noise) for b in base[t]] for t in base})


def run(**over):  # over: {cell key: kwargs of cell()}
    cs = {k: cell(**over.get(k, {})) for k, _ in G.SW_CELLS}
    rows, bad = G.verdict_sw(cs, n=2000); return rows, bad


rows, bad = run(); assert not bad and len(rows) == 5, (rows, bad)  # PASS
_, bad = run(on3=dict(di=0.0, dv=0.0)); assert any('on3 instrumental CI low' in b or 'mem-on 3 s instrumental CI low' in b for b in bad), bad  # on3 CI crosses 0
_, bad = run(off5=dict(di=-0.5, dv=-0.5)); assert any('instrumental CI high' in b for b in bad), bad  # a cell clearly worse
_, bad = run(off3=dict(dd=-0.3)); assert any('drums' in b for b in bad) and not any('bass' in b for b in bad), bad
_, bad = run(on5=dict(db=-0.3)); assert any('bass' in b for b in bad) and not any('drums' in b for b in bad), bad
_, bad = run(off3=dict(di=0.5, dv=-0.3)); assert any('differ in sign' in b for b in bad), bad
# off cells only need "not clearly worse": off3 CI low <= 0 is still a PASS
_, bad = run(off3=dict(di=0.05, dv=0.05, noise=0.05)); assert not bad, bad
# bootstrap is deterministic (fixed seed)
d = list(rng.normal(0.3, 1, 30)); assert G.boot_ci(d, 500) == G.boot_ci(d, 500)
# NaN pairs drop out
c = cell(); c['base']['drums'][0] = None; assert len(G.paired(c, 'drums')) == N - 1
print('verdict ok')

if os.environ.get('SW_SMOKE') == '0': print('smoke skipped'); sys.exit(0)
import torch, subprocess
if not os.environ.get('MODELS_CACHE'):  # worktree has no .cache: use the main checkout's
    common = subprocess.run(['git', '-C', str(HERE), 'rev-parse', '--git-common-dir'], capture_output=True, text=True).stdout.strip()
    os.environ['MODELS_CACHE'] = str(pathlib.Path(common).resolve().parent / '.cache/models')
import gate_sw as GS, ft_common as fc, segmem as S, models as M

# instrumental = mix - vocals (both sides): perfect vocal estimate gives a huge instrumental SDR, vocal estimate = 0 gives the SDR of the mix
mix = rng.normal(0, 1, (2, 8000)).astype(np.float32); voc = (0.3 * mix).astype(np.float32); z = np.zeros_like(mix)
r = GS.target_sdrs(mix, dict(vocals=voc, drums=z + 1, bass=z + 1), np.concatenate([voc, z + 1, z + 1]))
assert r['instrumental'] > 60 and r['vocals'] > 60, r
r0 = GS.target_sdrs(mix, dict(vocals=voc, drums=z + 1, bass=z + 1), np.concatenate([z, z + 1, z + 1]))
assert abs(r0['instrumental'] - float(S.sdr(mix - voc, mix))) < 1e-4, r0

root = pathlib.Path(os.environ['MODELS_CACHE']).parent / 'musdb18hq/test'; items = json.load(open(HERE.parent / 'finetune/eval_set.json'))
assert root.exists(), root
dev = torch.device('cpu')
with tempfile.TemporaryDirectory() as t:
    t = pathlib.Path(t); core = fc.load_core('sw', dev); ck = t / 'snap_0.pt'; torch.save(core.state_dict(), ck); del core  # candidate = shipped weights in the trainer's snapshot format
    one = [it for it in items if 'Resurrection' not in it['name']][:1]; (t / 'set.json').write_text(json.dumps(one))
    mm = GS.load_mm(None, dev); mc = GS.load_mm(str(ck), dev)  # also proves the snapshot loads strictly over MemModel
    out = {}
    for nm, ckpt, m in (('base', None, mm), ('cand', str(ck), mc)):
        a = types.SimpleNamespace(ckpt=ckpt, out=str(t / f'{nm}.json'), geoms='app', geom='3s', modes='off,on', limit=None, limit_sec=4.0, root=None, set=str(t / 'set.json'))
        out[nm] = GS.score(a, dev, m)
    files = GS.compare(out['base'], out['cand'], t / 'cells', ['3s'])
    assert set(files) == {'on3', 'off3'}
    for k, f in files.items():
        c = json.load(open(f)); assert len(c['songs']) == 1
        for tg in GS.TARGETS:
            dl = G.paired(c, tg)
            assert len(dl) == 1 and abs(dl[0]) < 1e-3, (k, tg, dl)
        print(k, {tg: round(c['base'][tg][0], 3) for tg in GS.TARGETS}, 'delta ~ 0')
print('smoke ok')
