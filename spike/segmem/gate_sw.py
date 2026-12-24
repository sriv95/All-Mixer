"""sw short-chunk fine-tune gate: score sw (BS-RoFormer SW) at the 3 s and 5 s plans, memory off (plain forward) and on (cache), per song, instrumental / vocals / drums / bass SDR, then compare a candidate with shipped sw.
  Baseline only (shipped weights):  python -I spike/segmem/gate_sw.py --out base.json
  Candidate + verdict:              python -I spike/segmem/gate_sw.py --ckpt picked.pt --out cand.json --base base.json [--outdir dir]
  Verdict only (both JSONs exist):  python -I spike/segmem/gate_sw.py --out cand.json --base base.json   (nothing is rescored; songs already in --out are skipped)
Mirrors gate_deux.py. Both runs use the same torch MemModel('sw') on the same --device; memory ON for a torch candidate = the same model with the time attention patched (models.MemModel, Stepper mode D), the candidate state dict loaded over the shipped one (snapshots are SwCore state dicts, keys 'm.*', stripped by models.deux_state_dict).
Geometry (--geoms): `app` (default) = planRof(3 s / 5 s, baseMs 702, hop 512) of src/rof-plan.ts that the shipped app runs: 153 frames / block 68224 and 254 / 120064 (bun-run). `eval` = the older spike eval plan 143 / 63488 and 230 / 108032 (models.py GEOMS, eval_segmem.py:68).
Options: --limit N songs, --limit-sec S (first S s of each 30 s clip, smoke), --geom 3s|5s|both, --modes off,on, --device cuda|mps|cpu, --root <dir of MUSDB test song folders>, --set eval_set.json (50 entries, default spike/finetune/eval_set.json); env MODELS_CACHE = dir with BS-Rofo-SW-Fixed.ckpt + sw-BS-Rofo-SW-Fixed.yaml.
49 songs: 'Skelpolu - Resurrection' has a silent vocal stem in its 30 s clip and is skipped on both sides (the silent-vocal skip, as eval_segmem.py).
Per song JSON: per_song[name][<cell>] = {instrumental, vocals, drums, bass, nonfinite, wall_s} with cell on3 on5 off3 off5, instrumental = mix - vocals estimate vs mix - vocals reference.
With --base, writes <outdir>/{on3,on5,off3,off5}s.json (paired base/cand arrays per target) and runs gate_verdict.py --sw; last line GATE: PASS|FAIL, exit 0|1."""
import argparse, json, pathlib, sys, time
import numpy as np, torch

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / 'duality_ft'))
import segmem as S, models as M, gate_verdict as G, job_util as ju

CELLS = {'off': 'A', 'on': 'D'}  # Stepper modes: A plain forward, D memory
TARGETS = ('instrumental', 'vocals', 'drums', 'bass')
SW_GEOMS = {'app': {'3s': (153, 68224), '5s': (254, 120064)}, 'eval': {'3s': (143, 63488), '5s': (230, 108032)}}  # (frames, block) at hop 512, overlap 8832


def load_mm(ckpt, dev):  # shipped sw, or the candidate state dict over it (MemModel keeps its attention patches)
    mm = M.MemModel('sw', dev)
    if ckpt: mm.m.load_state_dict(M.deux_state_dict(ckpt), strict=True); mm.m.eval()
    return mm


def target_sdrs(mix, ref, est):  # est [6, N]: vocals, drums, bass stereo pairs (MemModel picks); instrumental = mix - vocals
    e = dict(vocals=est[0:2], drums=est[2:4], bass=est[4:6]); e['instrumental'] = mix - e['vocals']
    r = dict(ref); r['instrumental'] = mix - ref['vocals']
    return {t: float(S.sdr(r[t], e[t])) for t in TARGETS}


def clip_items(path, limit_sec):
    items = json.load(open(path))
    if limit_sec:
        for it in items: it['dur'] = min(it['dur'], limit_sec)
    return items


def score(a, dev, mm=None):
    out = pathlib.Path(a.out); res = json.load(open(out)) if out.exists() else dict(device=str(dev), ckpt=a.ckpt, geoms=[], geom_set=a.geoms, per_song={})
    assert res.get('ckpt') == a.ckpt, f'{out} was scored with ckpt {res.get("ckpt")}, not {a.ckpt}'
    assert res.get('geom_set', a.geoms) == a.geoms, f'{out} used geometry {res.get("geom_set")}, not {a.geoms}'
    geoms = ['3s', '5s'] if a.geom == 'both' else [a.geom]; modes = a.modes.split(','); res['geoms'] = geoms; res['modes'] = modes; mm = mm or load_mm(a.ckpt, dev)
    for g in geoms:
        fr, block = SW_GEOMS[a.geoms][g]; S.set_geometry(512, fr, block); assert S.CHUNK - S.BLOCK > S.OV, 'chunk too short'
        steps = {c: S.Stepper(mm, CELLS[c], dev) for c in modes}
        for i, (name, mix, ref) in enumerate(M.clips_stems(clip_items(a.set, a.limit_sec), a.root, ['vocals', 'drums', 'bass'])):
            if a.limit and i >= a.limit: break
            if (ref['vocals'] ** 2).sum() < 1e-6: print('skip silent', name); continue
            r = res['per_song'].setdefault(name, {})
            if all(f'{c}{g}' in r for c in modes): continue
            if ju.past_deadline(): print('deadline reached before', g, name, flush=True); sys.exit(ju.DEADLINE_EXIT)
            line = []
            for c, st in steps.items():
                st.reset(); st.times = []; t0 = time.time(); est = S.stream(st, mix, 0)
                r[f'{c}{g}'] = dict(target_sdrs(mix, ref, est), nonfinite=int((~np.isfinite(est)).sum()), wall_s=time.time() - t0); line.append(f'{c} inst {r[f"{c}{g}"]["instrumental"]:7.3f}')
            print(f'{g} {name:44s} ' + ' '.join(line), flush=True)
            ju.write_json(out, res)
    ju.write_json(out, res); return res


def fin(v): return v if v is not None and np.isfinite(v) else None


def compare(base, cand, outdir, geoms, modes=('off', 'on')):  # per-cell paired files (same songs, same order), then the verdict
    outdir = pathlib.Path(outdir); outdir.mkdir(parents=True, exist_ok=True); files = {}
    for g in geoms:
        for c in modes:
            k = f'{c}{g}'; names = sorted(n for n in cand['per_song'] if k in cand['per_song'][n] and k in base['per_song'].get(n, {}))
            assert names, f'no common songs for {k}'
            files[f'{c}{g[:-1]}'] = outdir / f'{k}.json'  # verdict keys on3 on5 off3 off5; file names keep the s suffix
            json.dump(dict(cell=k, songs=names, base={t: [fin(base['per_song'][n][k][t]) for n in names] for t in TARGETS}, cand={t: [fin(cand['per_song'][n][k][t]) for n in names] for t in TARGETS}), open(outdir / f'{k}.json', 'w'), indent=1)
    return files


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--ckpt', help='candidate torch checkpoint (snap_<step>.pt, SwCore state dict); omit = shipped sw (baseline only)'); ap.add_argument('--out', required=True, help='per-song JSON of this run'); ap.add_argument('--base', help='per-song JSON of the shipped run: compare and print the verdict')
    ap.add_argument('--outdir', help='cell JSONs (default: next to --out)'); ap.add_argument('--geom', choices=['3s', '5s', 'both'], default='both'); ap.add_argument('--geoms', choices=list(SW_GEOMS), default='app'); ap.add_argument('--modes', default='off,on')
    ap.add_argument('--limit', type=int); ap.add_argument('--limit-sec', type=float, default=0); ap.add_argument('--root'); ap.add_argument('--device', default='cuda' if torch.cuda.is_available() else 'cpu')
    ap.add_argument('--set', default=str(S.HERE.parent / 'finetune/eval_set.json')); a = ap.parse_args()
    pathlib.Path(a.out).parent.mkdir(parents=True, exist_ok=True); res = score(a, torch.device(a.device))
    if not a.base: print('baseline/candidate scored:', len(res['per_song']), 'songs ->', a.out); sys.exit(0)
    files = compare(json.load(open(a.base)), res, a.outdir or pathlib.Path(a.out).parent / (pathlib.Path(a.out).stem + '_cells'), res['geoms'], res['modes'])
    assert set(files) == {'on3', 'on5', 'off3', 'off5'}, 'verdict needs --geom both and --modes off,on'
    sys.exit(G.main(['--sw'] + [x for k, v in files.items() for x in (f'--{k}', str(v))]))
