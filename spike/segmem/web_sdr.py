"""App-chained SDR on the browser path (WebGPU fp16, the built extension), scored like eval_segmem.py --app: same S.sdr per song and stem, same summ() (bootstrap + t CI) on paired per-song values.
  .venv/bin/python -I spike/segmem/web_sdr.py run --model deux|sw --mem on|off --out DIR [--songs spike/segmem/sdr15.json] [--limit N]
  .venv/bin/python -I spike/segmem/web_sdr.py summary --model deux|sw --out DIR [--torch spike/segmem/results/<file>.json]
run: writes the mixes (DIR/mix/<i>.f32), calls web_sdr.mjs for the songs without stems (resumable), scores into DIR/scores-<model>-<mem>.json (songs already scored are skipped).
summary: paired on vs off per stem (memory on = D, off = A), optional comparison with the torch --app JSON per song. Needs `bun run build` (dist/) first."""
import argparse, json, pathlib, subprocess, sys
import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parents[0] / 'duality_ft'))
import segmem as S  # noqa: E402
import models as M  # noqa: E402
import eval_segmem as E  # noqa: E402  (summ)

STEMS = {'deux': ['vocals'], 'sw': ['vocals', 'drums', 'bass', 'instrumental']}


def clip(it, names):
    return next(M.clips_stems([it], None, names))


def score(model, mem, out, items, idx):
    sp = out / f'scores-{model}-{mem}.json'; res = json.load(open(sp)) if sp.exists() else {}
    sd = out / 'stems' / f'{model}-{mem}'
    for i in idx:
        name = items[i]['name']
        if name in res or not (sd / f'{i}.json').exists(): continue
        meta = json.load(open(sd / f'{i}.json')); names = [n for n in meta['stems']]; n = meta['n']
        raw = np.fromfile(sd / f'{i}.f32', np.float32).reshape(len(names), 2, n)
        _, mix, ref = clip(items[i], ['vocals', 'drums', 'bass'] if model == 'sw' else ['vocals'])
        ref['instrumental'] = mix - ref['vocals']
        est = {k: raw[j] for j, k in enumerate(names)}; est['instrumental'] = mix - est['vocals']
        r = {t: float(S.sdr(ref[t], est[t])) for t in STEMS[model]}
        r['nonfinite'] = int(sum(meta['nonfinite'].values())); r['wall_s'] = meta['wall_s']; r['blocks'] = meta['blocks']; r['switched_off'] = meta['switchedOff']; r['rms'] = meta['rms']
        res[name] = r; json.dump(res, open(sp, 'w'), indent=1)
        print(f'{name:44s} ' + ' '.join(f'{t} {r[t]:7.3f}' for t in STEMS[model]) + f' ({r["wall_s"]:.0f}s, nonfinite {r["nonfinite"]}, switched_off {r["switched_off"]})', flush=True)
    return res


def main():
    ap = argparse.ArgumentParser(); ap.add_argument('cmd', choices=['run', 'summary']); ap.add_argument('--model', choices=['deux', 'sw'], required=True); ap.add_argument('--mem', choices=['on', 'off'])
    ap.add_argument('--out', required=True); ap.add_argument('--songs', default=str(HERE / 'sdr15.json')); ap.add_argument('--limit', type=int); ap.add_argument('--torch')
    a = ap.parse_args(); out = pathlib.Path(a.out); items = json.load(open(a.songs)); idx = list(range(len(items)))[:a.limit]
    if a.cmd == 'run':
        assert a.mem, '--mem on|off'
        (out / 'mix').mkdir(parents=True, exist_ok=True); sd = out / 'stems' / f'{a.model}-{a.mem}'; sd.mkdir(parents=True, exist_ok=True)
        todo = [i for i in idx if not (sd / f'{i}.json').exists()]
        for i in todo:
            f = out / 'mix' / f'{i}.f32'
            if not f.exists(): clip(items[i], [])[1].astype(np.float32).tofile(f)
        if todo:
            r = subprocess.run(['node', str(HERE / 'web_sdr.mjs'), '--model', a.model, '--mem', a.mem, '--out', str(out), '--songs', ','.join(map(str, todo))])
            if r.returncode: sys.exit(r.returncode)
        score(a.model, a.mem, out, items, idx); return
    on = json.load(open(out / f'scores-{a.model}-on.json')); off = json.load(open(out / f'scores-{a.model}-off.json'))
    names = [it['name'] for it in items[:a.limit] if it['name'] in on and it['name'] in off]
    tg = STEMS[a.model]; summ = {t: E.summ([off[n][t] for n in names], [on[n][t] for n in names]) for t in tg}
    for t in tg: print(t, json.dumps(summ[t]))
    print('wall_s per song pass: on median', np.median([on[n]['wall_s'] for n in names]), 'off median', np.median([off[n]['wall_s'] for n in names]))
    if a.torch:
        tr = json.load(open(a.torch))['per_song']
        for n in names:
            if n in tr: print(f'{n:44s} ' + ' '.join(f'{t} web {off[n][t]:.3f}->{on[n][t]:.3f} torch {tr[n]["A" if t == "vocals" else "A_" + t]:.3f}->{tr[n]["D" if t == "vocals" else "D_" + t]:.3f}' for t in tg))
    json.dump(summ, open(out / f'summary-{a.model}.json', 'w'), indent=1)


if __name__ == '__main__':
    main()
