"""sw memory-OFF eval in one of three modes on the 49 MUSDB test windows (eval_set.json, silent-vocal windows skipped), scoring vocals, drums, bass, instrumental (= mix - vocals).
  .venv/bin/python -I spike/segmem/eval_sw_long.py --mode long|3s|5s --device mps --out spike/segmem/results/sw_long_gap_<mode>.json [--limit N]
long: sw full chunk 588800 (sw-BS-Rofo-SW-Fixed.yaml chunk_size), step = chunk/2 (num_overlap 2), tail-aligned last window, Hamming OLA / clamp(counter)
      (same scheme as the deux 'long' of spike/duality/eval_long.py student_fn at e440d02, make_targets.py teacher).
3s / 5s: the app chained stream of eval_segmem.py --app, memory off (Stepper mode A): 3 s = 143 frames / block 63488, 5 s = 230 frames / block 108032 (hop 512; models.GEOMS)
Resumable: songs already in --out are skipped."""
import argparse, json, pathlib, sys, time
import numpy as np, torch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import segmem as S
import models as M

CHUNK_LONG = 588800
TG = ['vocals', 'drums', 'bass', 'instrumental']


def long_demix(mm, dev, mix):  # mix [2,N] -> [6 rows: vocals, drums, bass]
    n = mix.shape[1]; step = CHUNK_LONG // 2; win = torch.hamming_window(CHUNK_LONG).numpy()
    res = np.zeros((mm.nout, n), np.float32); cnt = np.zeros((1, n), np.float32)
    for i in range(0, n, step):
        if i + CHUNK_LONG > n: s, L = (n - CHUNK_LONG, CHUNK_LONG) if n >= CHUNK_LONG else (0, n)
        else: s, L = i, CHUNK_LONG
        part = mix[:, s:s + L]
        if L < CHUNK_LONG: part = np.pad(part, ((0, 0), (0, CHUNK_LONG - L)))
        y = mm.plain_run(torch.from_numpy(np.ascontiguousarray(part))[None].to(dev))[0].float().cpu().numpy()[:, :L]
        res[:, s:s + L] += y * win[:L]; cnt[:, s:s + L] += win[:L]
    return res / np.clip(cnt, 1e-10, None)


def chunk_attend(mm, bs=8):  # exact same math, batch dim in slices: the einsum similarity tensor of 1151 frames does not fit the 8 GB mps pool in one go
    from audio_separator.separator.uvr_lib_v5.roformer.attend import Attend
    for m in mm.m.modules():
        if isinstance(m, Attend):
            f = m.forward; m.forward = (lambda f: lambda q, k, v: torch.cat([f(q[i:i + bs], k[i:i + bs], v[i:i + bs]) for i in range(0, q.shape[0], bs)], 0))(f)


if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('--mode', choices=['long', '3s', '5s'], required=True); ap.add_argument('--device', default='mps'); ap.add_argument('--limit', type=int)
    ap.add_argument('--out', required=True); ap.add_argument('--set', default=str(S.HERE.parent / 'finetune/eval_set.json'))
    a = ap.parse_args(); dev = torch.device(a.device); out = pathlib.Path(a.out); out.parent.mkdir(parents=True, exist_ok=True)
    if a.mode != 'long':
        fr, block = (143, 63488) if a.mode == '3s' else (230, 108032)
        S.set_geometry(512, fr, block); assert S.CHUNK - S.BLOCK > S.OV
    res = json.load(open(out)) if out.exists() else dict(mode=a.mode, device=str(dev), model='sw', memory='off', per_song={})
    mm = M.MemModel('sw', dev)
    if a.mode == 'long': chunk_attend(mm)
    st = S.Stepper(mm, 'A', dev); items = json.load(open(a.set)); done = 0
    for name, mix, ref in M.clips_stems(items, None, ['vocals', 'drums', 'bass']):
        if a.limit and done >= a.limit: break
        if (ref['vocals'] ** 2).sum() < 1e-6: print('skip silent', name, flush=True); continue
        if name in res['per_song']: continue
        done += 1; ref['instrumental'] = mix - ref['vocals']; t0 = time.time()
        if a.mode == 'long': est = long_demix(mm, dev, mix)
        else: st.reset(); st.times = []; est = S.stream(st, mix, 0)
        e = dict(vocals=est[0:2], drums=est[2:4], bass=est[4:6]); e['instrumental'] = mix - e['vocals']
        r = {t: float(S.sdr(ref[t], e[t])) for t in TG}; r['nonfinite'] = int((~np.isfinite(est)).sum()); r['wall_s'] = time.time() - t0
        res['per_song'][name] = r; print(f'{name:44s} ' + ' '.join(f'{t} {r[t]:7.3f}' for t in TG) + f' ({r["wall_s"]:.0f}s)', flush=True)
        json.dump(res, open(out, 'w'), indent=1)
    print('DONE', a.mode, len(res['per_song']), 'songs, wall', sum(v['wall_s'] for v in res['per_song'].values()))
