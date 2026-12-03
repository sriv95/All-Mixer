"""r3 Default (MDX 9482) ship gate: candidate vs r2 through the same pipeline, per song, at 64 and 256 frames (run from the worktree root, torch on CUDA).
  python spike/finetune/gate_mdx_r3.py CAND.pt [--r2 r2.pt] [--device cuda] [--out gate_r3.json] [--musdb DIR] [--songs eval_set_49.json] [--n N]
Songs: eval_set_49.json = spike/duality/eval_set.json of 1f0bf88 (49 windows, 30 s from 30 s in; silent vocals skipped: sum(voc^2) < 1e-6). --musdb DIR remaps each song dir to DIR/<name> (PC).
Pipeline: mdx_torch.separate(fn, mix, T) = app MdxStream at a fixed T (verified same chunking, see select_mdx_r3.py docstring). Same model weights code as eval_mdx_ckpt.py (mt.load / mt.load_trained).
Paired t as spike/duality/stats_mdx_r2.py (1f0bf88): d = cand - r2 per song, 95% CI = mean +- t(0.975, df=n-1) * sd / sqrt(n) (stdlib statistics.stdev; 2.0106 for df=48).
PASS: short (64) diff CI lower bound > 0 AND long (256) diff CI lower bound > -0.1. Exit 0 pass, 1 fail."""
import argparse, json, math, pathlib, statistics as st, sys, time
import numpy as np, soundfile as sf, torch

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import mdx_torch as mt

SR = 44100
FRAMES = (64, 256)
R2_DEFAULT = pathlib.Path('/Users/sriv/Space/progress/All-Mixer/teacher-distill-results/mdx_r2/best_by_sdr.pt')


def t_crit(df):  # two-sided 95 %
    if df == 48: return 2.0106  # the constant stats_mdx_r2.py uses
    from scipy import stats
    return float(stats.t.ppf(0.975, df))


def paired_t(d):  # d = per-song differences; same formula as stats_mdx_r2.py ci() but df = n-1 for any n
    n = len(d); assert n >= 2, n; m = st.mean(d); h = t_crit(n - 1) * st.stdev(d) / math.sqrt(n)
    return dict(n=n, mean=m, lo=m - h, hi=m + h)


def sdr(ref, est): return float(10 * np.log10((ref ** 2).sum() / (((ref - est) ** 2).sum() + 1e-12)))


def load_songs(path, musdb=None, names=None, n=None):  # yields (name, mix[2,n], voc[2,n]); silent vocals skipped
    items = json.load(open(path)); out = []
    for it in items[:n] if n else items:
        if names is not None and it['name'] not in names: continue
        d = pathlib.Path(musdb) / it['name'] if musdb else pathlib.Path(it['dir'])
        a0 = int(it['start'] * SR); k = int(it['dur'] * SR)
        mix = sf.read(d / 'mixture.wav', start=a0, frames=k, dtype='float32')[0].T.copy(); voc = sf.read(d / 'vocals.wav', start=a0, frames=k, dtype='float32')[0].T.copy()
        if (voc ** 2).sum() < 1e-6: print('skip silent', it['name'], flush=True); continue
        out.append((it['name'], mix, voc))
    return out


def load_model(p, dev):
    m = mt.load_trained(p) if p != 'base' else mt.load()
    return m.eval().to(dev)


@torch.no_grad()
def score(m, songs, T, dev, tag=''):  # {name: sdr} at a fixed T
    f = lambda x: m(x.to(dev)).cpu(); r = {}
    for name, mix, voc in songs:
        t0 = time.time(); r[name] = sdr(voc, mt.separate(f, mix, T)); print(f'{tag} T={T} {name:40s} {r[name]:7.3f} dB {time.time() - t0:.1f}s', flush=True)
    return r


def compare(cand, ref):  # per-name dicts -> mean SDR each, mean diff, CI
    names = sorted(set(cand) & set(ref)); c = [cand[k] for k in names]; r = [ref[k] for k in names]
    return dict(n=len(names), cand_mean=st.mean(c), ref_mean=st.mean(r), diff=paired_t([a - b for a, b in zip(c, r)]))


if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('cand'); ap.add_argument('--r2', default=str(R2_DEFAULT)); ap.add_argument('--device', default='cuda')
    ap.add_argument('--songs', default=str(HERE / 'eval_set_49.json')); ap.add_argument('--musdb'); ap.add_argument('--n', type=int); ap.add_argument('--out', default='gate_r3.json')
    a = ap.parse_args(); songs = load_songs(a.songs, a.musdb, n=a.n); dev = a.device
    res = dict(argv=sys.argv, device=dev, cand=a.cand, r2=a.r2, frames={})
    for tag, p in (('cand', a.cand), ('r2', a.r2)):
        m = load_model(p, dev); res[tag] = {T: score(m, songs, T, dev, tag) for T in FRAMES}; del m
    for T in FRAMES: res['frames'][T] = compare(res['cand'][T], res['r2'][T])
    s, l = res['frames'][64]['diff'], res['frames'][256]['diff']
    res['pass_short'] = s['lo'] > 0; res['pass_long'] = l['lo'] > -0.1; res['pass'] = res['pass_short'] and res['pass_long']
    for T in FRAMES:
        c = res['frames'][T]; print(f"T={T} n={c['n']} cand {c['cand_mean']:.3f} r2 {c['ref_mean']:.3f} diff {c['diff']['mean']:+.3f} 95%CI [{c['diff']['lo']:+.3f}, {c['diff']['hi']:+.3f}]")
    print(f"short(64) lo > 0: {res['pass_short']}; long(256) lo > -0.1: {res['pass_long']}; GATE {'PASS' if res['pass'] else 'FAIL'}")
    json.dump(res, open(a.out, 'w'), indent=1); sys.exit(0 if res['pass'] else 1)
