"""Snapshot pick for the short-chunk fine-tune (restored from 19d6a48, adapted to --model deux): score every snap_<step>.pt of a run (snap_0.pt = step-0 baseline) on WHOLE MUSDB validation-split songs (ft_common.VALID14, 14 songs), as a delta vs the stock model or --base ckpt.
  python spike/duality_ft/pick_snapshot.py --model deux --snaps td/runs/deux_short --musdb data/train --out spike/segmem/results/deux_short_pick.json --out-pick td/runs/deux_short/picked.txt
Modes (app-chained streaming, segmem.stream, memory off, silent-vocal songs skipped): off3 = 3 s plan (166 frames, block 63488), off5 = 5 s plan (276 frames, block 112000; planRof(5 s, baseMs 702)), off2 = 2 s default geometry (112 frames, block 39680).
Per snapshot and mode: mean over songs of (snapshot SDR - base SDR). Pick rule (gate-style: every mode must not lose): maximize min(off3, off5, off2) (ties: later step); the baseline (delta 0 on every mode) competes, so a run that never beats it picks the base.
Base SDRs are scored once. The JSON is rewritten after every (checkpoint, song), so a rerun with the same --out resumes. No --base = stock deux.
--model sw: scores sw (models.MemModel('sw'), plain forward) per snapshot on the same VALID14 songs, modes off3 and off5 only, geometry --geoms app (default: planRof hop 512 baseMs 702 = 153 frames / block 68224 and 254 / 120064, src/ml/rof-plan.ts, bun-run; what the app ships) or eval (143 / 63488, 230 / 108032, models.py GEOMS). Metric = instrumental SDR (mix - vocals estimate vs mix - vocals reference); score = mean of the off3 and off5 deltas (ties: later step). Needs env MODELS_CACHE in a worktree.
--limit-sec S scores only the first S seconds of each song (default 0 = whole song); --songs a,b,.. overrides the list (tests)."""
import argparse, json, pathlib, re, sys
import numpy as np, soundfile as sf, torch

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parent / 'segmem'))
import ft_common as fc, job_util as ju, models as M  # M.DEUX_GEOMS = the one app plan definition (also gate_deux.py)
MODES = (('off3', 'A', *M.DEUX_GEOMS['3s'][:2]), ('off5', 'A', *M.DEUX_GEOMS['5s'][:2]), ('off2', 'A', 112, 39680))


def sw_modes(geoms='app'):
    import gate_sw as GS
    return tuple((f'off{g[0]}', 'A', *GS.SW_GEOMS[geoms][g]) for g in ('3s', '5s'))


def pick_score(d, sw=False): return sum(d[m] for m in ('off3', 'off5')) / 2 if sw else min(d[m] for m, *_ in MODES)


def pick(deltas, sw=False):  # deltas: {name: {mode: delta}} mean deltas vs base -> (best name, its score); ties go to the later step
    key = lambda n: (pick_score(deltas[n], sw), int(re.sub(r'\D', '', n) or 0))
    best = max(deltas, key=key); return best, pick_score(deltas[best], sw)


def finite(v): return np.isfinite(v)


def snaps_of(d):
    f = sorted(pathlib.Path(d).glob('snap_*.pt'), key=lambda p: int(re.sub(r'\D', '', p.stem))); assert f, f'no snap_*.pt in {d}'; return f


def score_ckpt(core, musdb, songs, dev, limit_sec, store, save, modes=MODES, sw=False):  # store[mode][song] = SDR (sw: instrumental SDR); skips what is already there
    import segmem as S
    for song in songs:
        todo = [m for m in modes if song not in store.setdefault(m[0], {})]
        if not todo: continue
        if ju.past_deadline(): print('deadline reached before', song, flush=True); sys.exit(ju.DEADLINE_EXIT)
        d = pathlib.Path(musdb) / song; sr = sf.info(d / 'mixture.wav').samplerate; n = int(limit_sec * sr) if limit_sec else -1
        mix = sf.read(d / 'mixture.wav', frames=n, dtype='float32')[0].T.copy(); voc = sf.read(d / 'vocals.wav', frames=n, dtype='float32')[0].T.copy(); assert sr == 44100, d
        for name, mode, fr, block in todo:
            S.set_geometry(512 if sw else 441, fr, block)
            if (voc ** 2).sum() < 1e-6: store[name][song] = None; continue
            st = S.Stepper(core, mode, dev); st.reset(); est = S.stream(st, mix, 0); store[name][song] = float(S.sdr(mix - voc, mix - est[0:2])) if sw else float(S.sdr(voc, est))
        save()


def deltas_of(base, new, modes=MODES):  # mean over songs with a finite SDR on both sides
    out = {}
    for m, *_ in modes:
        d = [new[m][s] - base[m][s] for s in base[m] if s in new[m] and base[m][s] is not None and new[m][s] is not None and finite(base[m][s]) and finite(new[m][s])]
        out[m] = float(np.mean(d)) if d else float('-inf')
    return out


def main():
    ap = argparse.ArgumentParser(); ap.add_argument('--snaps', required=True); ap.add_argument('--base', help='checkpoint scored as the baseline (default: the stock model)'); ap.add_argument('--musdb', required=True); ap.add_argument('--out', required=True); ap.add_argument('--out-pick')
    ap.add_argument('--songs'); ap.add_argument('--limit-sec', type=float, default=0); ap.add_argument('--device', default='cuda' if torch.cuda.is_available() else 'cpu'); ap.add_argument('--model', choices=['duality', 'deux', 'sw'], default='deux'); ap.add_argument('--models-dir'); ap.add_argument('--geoms', choices=['app', 'eval'], default='app', help='sw only')
    a = ap.parse_args(); dev = torch.device(a.device); import eval_duality as ed, segmem as S
    songs = [x.strip() for x in a.songs.split(',')] if a.songs else list(fc.VALID14); out = pathlib.Path(a.out); out.parent.mkdir(parents=True, exist_ok=True)
    res = json.load(open(out)) if out.exists() else dict(songs=songs, base_ckpt=a.base, base={}, snaps={}, deltas={})
    save = lambda: ju.write_json(out, res)
    sw = a.model == 'sw'; modes = sw_modes(a.geoms) if sw else MODES
    if sw: import gate_sw as GS
    def load(p):
        if sw: return GS.load_mm(p, dev)
        core = fc.load_core(a.model, dev, a.models_dir)
        return (ed.load_ckpt(core, str(p)) if p else core).to(dev).eval()
    keep = (S.HOP, S.FR, S.BLOCK, S.OV)
    print('base', a.base or 'stock', flush=True); score_ckpt(load(a.base), a.musdb, songs, dev, a.limit_sec, res['base'], save, modes, sw)
    for p in snaps_of(a.snaps):
        print('snapshot', p.name, flush=True); st = res['snaps'].setdefault(p.name, {}); score_ckpt(load(p), a.musdb, songs, dev, a.limit_sec, st, save, modes, sw)
        res['deltas'][p.name] = deltas_of(res['base'], st, modes); print(p.name, {k: round(v, 4) for k, v in res['deltas'][p.name].items()}, 'score', round(pick_score(res['deltas'][p.name], sw), 4), flush=True); save()
    S.set_geometry(*keep)
    res['deltas']['base'] = {m: 0.0 for m, *_ in modes}  # the baseline competes with delta 0
    best, sc = pick(res['deltas'], sw); res.update(picked=best, picked_path=a.base or 'stock' if best == 'base' else str(pathlib.Path(a.snaps) / best), picked_score=sc); save()
    print(f'{"snapshot":16s} {"off3":>8s} {"off5":>8s} {"off2":>8s} {"score":>8s}')
    for n, d in res['deltas'].items(): print(f'{n:16s} {d["off3"]:+8.3f} {d["off5"]:+8.3f} {d.get("off2", float("nan")):+8.3f} {pick_score(d, sw):+8.3f}' + ('  <- picked' if n == best else ''))
    if a.out_pick: pathlib.Path(a.out_pick).write_text(res['picked_path'] + '\n')
    print('PICKED', res['picked_path'])


if __name__ == '__main__': main()
