"""Guitar split (becruily Mel-Band RoFormer) at the app's chunk vs a short and a long chunk, on MUSDB18-HQ test windows.
Rules and limits: RESULTS.md "Guitar split chunk gap". Statistics: stats_guitar_gap.py (reads only the JSON).
  .venv/bin/python -I spike/segmem/eval_guitar_gap.py --data <musdb18hq/test, read only> --cache <dir for sw guitar stems> --out <json> [--limit N] [--device mps]
Input of becruily = mixture - true vocals. Each condition is the app's streaming scheme (src/ml/roformer.ts: zero history, chunk = history + block,
raised-cosine cross-fade over OVERLAP) with only the block length changed. The stream starts PAD before the scored window and reads real song audio
until the block that completes the window. sw (BS-RoFormer SW, long mode of eval_sw_long.py) runs on the full mixture: independent guitar estimate.
Resumable: songs already in --out are skipped; sw stems are cached in --cache."""
import argparse, json, math, os, pathlib, resource, sys, time
import numpy as np, soundfile as sf, torch

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parent / 'bench'))

SR, HOP, CONTEXT = 44100, 441, 439  # CONTEXT: src/ml/rof-plan.ts
OVERLAP = 22016  # GUITAR_OVERLAP
BLOCKS = dict(short=132352, app=242432, long=462592)  # app = GUITAR_BLOCK; long = the block whose chunk is the yaml's audio.chunk_size 485100
NATIVE_CHUNK = 485100
PAD = NATIVE_CHUNK // 2  # real audio before the scored window (and at least this much after, for sw)
LEAK_FLOOR = 1e-4  # drums+bass energy share floor: leak_db >= -40 dB
SKIP_DB = -30.0  # skip a song when the sw guitar is this far below the accompaniment (RMS, scored window)
STEMS = ('vocals', 'drums', 'bass', 'other')


def chunk_of(block):  # makeGeometry(block, OVERLAP, 0).chunk
    return math.ceil((block + OVERLAP + CONTEXT) / HOP) * HOP


def blocks_for(n, block):  # block runs needed until output [0, n) is final
    return math.ceil((n + OVERLAP) / block)


def stream(fn, x, block, n):
    """fn([2, chunk]) -> [2, chunk]. x [2, >= blocks_for(n) * block] -> [2, n], as GuitarStage + RoformerStream do it."""
    R, C = OVERLAP, chunk_of(block)
    K, nb = C - block, blocks_for(n, block)
    E = K - R
    assert x.shape[1] >= nb * block and E >= 0
    buf = np.concatenate([np.zeros((2, K), np.float32), x[:, :nb * block]], 1)
    ramp = (0.5 - 0.5 * np.cos(np.pi * (np.arange(R) + 0.5) / R)).astype(np.float32)
    tail = np.zeros((2, R), np.float32)
    out = np.zeros((2, nb * block), np.float32)
    for b in range(nb):
        y = fn(buf[:, b * block:b * block + C])
        seg = y[:, E:E + block].copy()
        seg[:, :R] = tail * (1 - ramp) + seg[:, :R] * ramp
        u = b * block - R  # seg holds output [u, u + block)
        out[:, max(u, 0):u + block] = seg[:, max(-u, 0):]
        tail = y[:, E + block:].copy()
    return out[:, :n]


def becruily(dev):
    import guitar_bench as gb
    cache = ROOT / '.cache/models'
    gb.MEL['becruily'] = (cache / 'guitar-config_guitar_becruily.yaml', cache / 'becruily_guitar.ckpt')  # guitar_bench's .cache/guitar does not exist
    # same build as gb.load_mel, but the module is needed to move it to the device
    import functools, yaml
    from audio_separator.separator.uvr_lib_v5.roformer import mel_band_roformer as mbr
    config, ckpt = gb.MEL['becruily']
    cfg = yaml.unsafe_load(open(config))
    if not cfg['model'].get('linear_transformer_depth'):
        cfg['model'].pop('linear_transformer_depth', None)
    mbr.MaskEstimator = functools.partial(mbr.MaskEstimator, mlp_expansion_factor=cfg['model'].get('mlp_expansion_factor', 4))
    m = mbr.MelBandRoformer(**cfg['model'])
    sd = torch.load(ckpt, map_location='cpu', weights_only=False)  # trusted local file
    m.load_state_dict(sd.get('state_dict', sd), strict=True)
    m = m.to(dev).eval()

    @torch.no_grad()
    def run(x):
        y = m(torch.from_numpy(np.ascontiguousarray(x))[None].to(dev))[0].float().cpu().numpy()
        y = y.reshape(2, -1)
        assert y.shape == x.shape, (y.shape, x.shape)
        return y
    return run


def read(d, stem):
    x, sr = sf.read(d / f'{stem}.wav', dtype='float32')
    assert sr == SR and x.ndim == 2, d
    return x.T


def cut(x, a, b):  # x[:, a:b], zeros outside the song
    out = np.zeros((2, b - a), np.float32)
    s, e = max(a, 0), min(b, x.shape[1])
    out[:, s - a:e - a] = x[:, s:e]
    return out


def rms(x):
    return float(np.sqrt(np.mean(np.square(x, dtype=np.float64))))


def db(a, b=1.0):
    return float(20 * np.log10((a + 1e-12) / (b + 1e-12)))


def sdr(ref, est):
    ref, est = ref.astype(np.float64), est.astype(np.float64)
    return float(10 * np.log10(((ref ** 2).sum() + 1e-12) / (((ref - est) ** 2).sum() + 1e-12)))


def measures(est, true, acc, ref_sw):
    from guitar_bench import shares
    p = shares(est.T, {k: true[k].T for k in STEMS})
    leak = p['drums'] + p['bass']
    return dict(leak_db=float(10 * np.log10(max(leak, LEAK_FLOOR))), leak=leak, vocals=p['vocals'], other=p['other'], resid=p['resid'],
                level_db=db(rms(est), rms(acc)), sdr_vs_sw=sdr(ref_sw, est), nonfinite=int((~np.isfinite(est)).sum()))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', required=True); ap.add_argument('--cache', required=True); ap.add_argument('--out', required=True)
    ap.add_argument('--set', default=str(HERE.parent / 'finetune/eval_set.json')); ap.add_argument('--limit', type=int); ap.add_argument('--device', default='mps')
    a = ap.parse_args()
    data, cache, out = pathlib.Path(a.data).resolve(), pathlib.Path(a.cache).resolve(), pathlib.Path(a.out).resolve()
    assert not any(p.is_relative_to(data) for p in (cache, out)), 'never write into the data dir'
    cache.mkdir(parents=True, exist_ok=True); out.parent.mkdir(parents=True, exist_ok=True)
    settings = dict(blocks=BLOCKS, chunks={k: chunk_of(v) for k, v in BLOCKS.items()}, overlap=OVERLAP, pad=PAD, leak_floor=LEAK_FLOOR, skip_db=SKIP_DB, device=a.device)
    assert settings['chunks']['long'] == NATIVE_CHUNK
    res = json.load(open(out)) if out.exists() else dict(settings=settings, per_song={}, skipped={})
    assert res['settings'] == settings, f'{out} was made with other settings: {res["settings"]}'
    dev = torch.device(a.device)

    def save():
        tmp = out.with_suffix('.tmp'); tmp.write_text(json.dumps(res, indent=1)); os.replace(tmp, out)

    items = json.load(open(a.set))
    todo, done = [], 0
    for it in items:
        d, name = data / pathlib.Path(it['dir']).name, it['name']
        a0 = int(it['start'] * SR); a1 = a0 + int(it['dur'] * SR)
        if (read(d, 'vocals')[:, a0:a1] ** 2).sum() < 1e-6:  # the silent-vocal window of the other 49-song evals
            continue
        if a.limit and done >= a.limit:
            break
        done += 1
        if name not in res['per_song'] and name not in res['skipped']:
            todo.append((d, name, a0, a1))
    print(f'{len(todo)} songs to do, {len(res["per_song"])} done, {len(res["skipped"])} skipped', flush=True)

    # Pass 1: sw on the mixture (one model in memory at a time)
    need_sw = [t for t in todo if not (cache / f'{t[1]}.npz').exists()]
    if need_sw:
        import models as M
        import eval_sw_long as L
        mm = M.MemModel('sw', dev); mm.picks, mm.nout = [M.SW_STEMS.index('guitar')], 2
        L.chunk_attend(mm)
        for d, name, a0, a1 in need_sw:
            t0 = time.time()
            y = L.long_demix(mm, dev, cut(read(d, 'mixture'), a0 - PAD, a1 + PAD))[:, PAD:PAD + a1 - a0]
            assert np.isfinite(y).all(), name
            tmp = cache / f'{name}.tmp.npz'; np.savez(tmp, guitar=y.astype(np.float16)); os.replace(tmp, cache / f'{name}.npz')
            print(f'sw {name} ({time.time() - t0:.0f}s)', flush=True)
        del mm
        if a.device == 'mps':
            torch.mps.empty_cache()

    # Pass 2: becruily
    run = becruily(dev) if todo else None
    for d, name, a0, a1 in todo:
        t0 = time.time(); n = a1 - a0
        sw = np.load(cache / f'{name}.npz')['guitar'].astype(np.float32)
        assert sw.shape == (2, n), name
        mix = read(d, 'mixture')
        true = {k: cut(read(d, k), a0, a1) for k in STEMS}
        acc_song = mix - read(d, 'vocals')
        acc = cut(acc_song, a0, a1)
        sw_db = db(rms(sw), rms(acc))
        if sw_db < SKIP_DB:
            res['skipped'][name] = dict(sw_level_db=sw_db); save(); print(f'skip quiet guitar {name} {sw_db:.1f} dB', flush=True)
            continue
        r = dict(sw_level_db=sw_db, cond={}, zero_padded={}, sec={})
        est = {}
        for c, block in BLOCKS.items():
            t1 = time.time()
            end = a0 - PAD + blocks_for(PAD + n, block) * block
            r['zero_padded'][c] = max(0, end - acc_song.shape[1])
            est[c] = stream(run, cut(acc_song, a0 - PAD, end), block, PAD + n)[:, PAD:]
            r['sec'][c] = time.time() - t1
            r['cond'][c] = measures(est[c], true, acc, sw)
        for c in ('app', 'short'):
            r['cond'][c]['self_sdr'] = sdr(est['long'], est[c])
        r['wall_s'] = time.time() - t0
        res['per_song'][name] = r; save()
        print(f'{name} sw {sw_db:.1f} dB ' + ' | '.join(f'{c} leak {v["leak_db"]:.2f} sw-sdr {v["sdr_vs_sw"]:.2f}' for c, v in r['cond'].items()) + f' ({r["wall_s"]:.0f}s)', flush=True)
    mps = torch.mps.driver_allocated_memory() / 1e9 if a.device == 'mps' else 0
    print(f'DONE {len(res["per_song"])} songs, {len(res["skipped"])} skipped; peak rss {resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1e9:.2f} GB, mps driver at end {mps:.2f} GB')


if __name__ == '__main__':
    main()
