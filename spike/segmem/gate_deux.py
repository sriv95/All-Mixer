"""Deux short-chunk fine-tune gate: score deux at the app geometry (3 s and 5 s plans), memory off (plain forward) and on (cache), per song, then compare a candidate with shipped deux.
  Baseline only (shipped weights):  python -I spike/segmem/gate_deux.py --out base.json
  Candidate + verdict:              python -I spike/segmem/gate_deux.py --ckpt best.pt --out cand.json --base base.json [--outdir dir]
  Verdict only (both JSONs exist):  python -I spike/segmem/gate_deux.py --out cand.json --base base.json   (nothing is rescored; songs already in --out are skipped)
Options: --limit N songs, --geom 3s|5s|both, --device cuda|cpu, --root <dir of MUSDB test song folders> (PC: D:\\All-Mixer-Train-model\\data\\test), --set eval_set.json (49 songs, default spike/finetune/eval_set.json); env MODELS_CACHE = dir with becruily_deux.ckpt + deux-config.yaml.
Resumable: per-song results are written after every song. With --base, writes <outdir>/{on3,on5,off3,off5}.json (paired candidate minus shipped, summary with n, delta_mean, boot_ci, t_ci, wins, losses) and runs gate_verdict.py --deux; last line GATE: PASS|FAIL, exit 0|1.
Songs with silent vocals are skipped on both sides (as eval_segmem.py)."""
import argparse, json, pathlib, sys, time
import numpy as np, torch

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import segmem as S, models as M, eval_segmem as E, gate_verdict as G

CELLS = {'off': 'A', 'on': 'D'}  # Stepper modes: A plain forward, D memory


def score(a, dev):
    out = pathlib.Path(a.out); res = json.load(open(out)) if out.exists() else dict(device=str(dev), ckpt=a.ckpt, geoms=[], per_song={})
    assert res.get('ckpt') == a.ckpt, f'{out} was scored with ckpt {res.get("ckpt")}, not {a.ckpt}'
    geoms = ['3s', '5s'] if a.geom == 'both' else [a.geom]
    mm = M.MemModel('deux', dev, a.ckpt); res['geoms'] = geoms
    for g in geoms:
        fr, block, _ = M.DEUX_GEOMS[g]; S.set_geometry(441, fr, block); assert S.CHUNK - S.BLOCK > S.OV, 'chunk too short'
        steps = {c: S.Stepper(mm, m, dev) for c, m in CELLS.items()}
        for i, (name, mix, ref) in enumerate(M.clips_stems(json.load(open(a.set)), a.root, ['vocals'])):
            if a.limit and i >= a.limit: break
            voc = ref['vocals']
            if (voc ** 2).sum() < 1e-6: print('skip silent', name); continue
            r = res['per_song'].setdefault(name, {})
            if all(f'{c}{g}' in r for c in CELLS): continue
            for c, st in steps.items():
                st.reset(); st.times = []; t0 = time.time(); est = S.stream(st, mix, 0)
                nb = int((~np.isfinite(est)).sum()); r[f'{c}{g}'] = float(S.sdr(voc, est)); r[f'{c}{g}_nonfinite'] = nb; r[f'{c}{g}_wall_s'] = time.time() - t0
            print(f'{g} {name:44s} off {r["off" + g]:7.3f} on {r["on" + g]:7.3f}', flush=True)
            json.dump(res, open(out, 'w'), indent=1)
    json.dump(res, open(out, 'w'), indent=1); return res


def compare(base, cand, outdir, geoms):  # per-cell paired summary files, then the verdict
    outdir = pathlib.Path(outdir); outdir.mkdir(parents=True, exist_ok=True); files = {}
    for g in geoms:
        for c in CELLS:
            k = f'{c}{g}'; names = sorted(n for n in cand['per_song'] if k in cand['per_song'][n] and k in base['per_song'].get(n, {}) and np.isfinite([cand['per_song'][n][k], base['per_song'][n][k]]).all())
            assert names, f'no common songs for {k}'
            files[f'{c}{g[:-1]}'] = outdir / f'{k}.json'  # verdict keys on3 on5 off3 off5; per-song keys and file names keep the s suffix
            json.dump(dict(cell=k, summary=E.summ([base['per_song'][n][k] for n in names], [cand['per_song'][n][k] for n in names]), songs=names), open(outdir / f'{k}.json', 'w'), indent=1)
    return files


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--ckpt', help='candidate torch checkpoint; omit = shipped deux (baseline only)'); ap.add_argument('--out', required=True, help='per-song JSON of this run'); ap.add_argument('--base', help='per-song JSON of the shipped run: compare and print the verdict')
    ap.add_argument('--outdir', help='cell summary JSONs (default: next to --out)'); ap.add_argument('--geom', choices=['3s', '5s', 'both'], default='both'); ap.add_argument('--limit', type=int); ap.add_argument('--root'); ap.add_argument('--device', default='cuda' if torch.cuda.is_available() else 'cpu')
    ap.add_argument('--set', default=str(S.HERE.parent / 'finetune/eval_set.json')); a = ap.parse_args()
    pathlib.Path(a.out).parent.mkdir(parents=True, exist_ok=True); res = score(a, torch.device(a.device))
    if not a.base: print('baseline/candidate scored:', len(res['per_song']), 'songs ->', a.out); sys.exit(0)
    files = compare(json.load(open(a.base)), res, a.outdir or pathlib.Path(a.out).parent / (pathlib.Path(a.out).stem + '_cells'), res['geoms'])
    assert set(files) == {'on3', 'on5', 'off3', 'off5'}, 'verdict needs --geom both'
    sys.exit(G.main(['--deux'] + [x for k, v in files.items() for x in (f'--{k}', str(v))]))
