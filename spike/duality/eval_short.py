"""App-faithful short-chunk vocal SDR of the duality student: Python emulation of src/ml/roformer.ts RoformerStream (fp32 ONNX CPU core, fp64 STFT)
at the 3 s plan (230 frames, block 91648, overlap 8832; spike/duality/plan.ts 302 -> src/ml/rof-plan.ts planRof), 50-window set of feat/kim2-finetune.
  OMP_NUM_THREADS=4 .venv/bin/python -I spike/duality/eval_short.py [--n N]     -> results/short_student_py.json (+ writes student-meta.json for stream_eval_set.mjs)
Scoring = feat/kim2-finetune:spike/finetune/eval.py sdr() + silent skip (sum(voc^2) < 1e-6). Paired delta vs kim2 T=96 baseline reported."""
import argparse, json, pathlib, subprocess, sys
import numpy as np, onnxruntime as ort, soundfile as sf, torch, yaml
from safetensors.torch import load_file

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
MAIN = pathlib.Path('/Users/sriv/Space/Repos/All-Mixer')
CACHE = MAIN / '.cache/duality'
BASE = pathlib.Path('/Users/sriv/Space/progress/All-Mixer/kim2-finetune-results/kim2_baseline.json')
NFFT, PAD, BINS = 2048, 1024, 1025
HOP, FRAMES, BLOCK, OVERLAP = 441, 230, 91648, 8832  # plan.ts at 3 s, base 302 ms
CHUNK = (FRAMES - 1) * HOP; K = CHUNK - BLOCK; E = K - OVERLAP; PADDED = CHUNK + NFFT  # roformer.ts constructor :100-112


def student_meta():  # same fields as scripts/export-roformer.py:168-176 (sel = m.freq_indices, bands = m.num_bands_per_freq)
    sys.path.insert(0, str(HERE))
    from pooled_mel_band_roformer import PooledMelBandRoformer
    cfg = yaml.safe_load(open(CACHE / 'config.yaml'))
    m = PooledMelBandRoformer(**cfg['model']); m.load_state_dict(load_file(CACHE / 'model.safetensors'), strict=True)
    return dict(nFft=NFFT, hop=HOP, sel=m.freq_indices.tolist(), bands=m.num_bands_per_freq.tolist())


def sdr(ref, est): return 10 * np.log10((ref ** 2).sum() / (((ref - est) ** 2).sum() + 1e-12))  # eval.py:42


class Stream:
    def __init__(s, sess, meta):
        s.sess = sess; s.sel = np.array(meta['sel']); s.inv = 1 / np.maximum(np.array(meta['bands'], dtype=np.float32), 1e-8)
        s.win = 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(NFFT) / NFFT)  # :107 periodic Hann
        env = np.zeros(PADDED)
        for t in range(FRAMES): env[t * HOP:t * HOP + NFFT] += s.win ** 2
        s.norm = np.where(env > 1e-11, 1 / np.maximum(env, 1e-300), 1.0)  # :111
        s.ramp = 0.5 - 0.5 * np.cos(np.pi * (np.arange(OVERLAP) + 0.5) / OVERLAP)  # :112
        s.chunk = np.zeros((2, CHUNK), np.float32); s.tail = np.zeros((2, OVERLAP), np.float32)  # reset() :115

    def process(s, blk):  # blk [2, BLOCK] -> out [2, BLOCK]; analyze :122-153 + model + synthesize :160-213
        c = s.chunk; c[:, :K] = c[:, BLOCK:].copy(); c[:, K:] = blk  # :124-127 slide, new block at K
        p = np.pad(c.astype(np.float64), ((0, 0), (PAD, PAD)), mode='reflect')  # :131-133 centre reflect, torch centre=True
        fr = np.lib.stride_tricks.sliding_window_view(p, NFFT, axis=1)[:, ::HOP][:, :FRAMES] * s.win  # [2, F, NFFT]
        X = np.fft.rfft(fr, axis=-1)  # [2, F, BINS]
        ch, bn = s.sel & 1, s.sel >> 1  # :148-150 sel = bin*2 + channel
        g = X[ch, :, bn].T  # [F, nsel] complex
        x = np.stack([g.real, g.imag], -1).reshape(1, FRAMES, -1).astype(np.float32)  # :151-152
        m = s.sess.run(None, {'x': x})[0][0].reshape(FRAMES, -1, 2)
        acc = np.zeros((FRAMES, 2 * BINS), np.complex128); np.add.at(acc, (slice(None), s.sel), m[..., 0] + 1j * m[..., 1])  # :170-176 mask sum
        mask = acc.reshape(FRAMES, BINS, 2) * s.inv[None, :, None]  # :188 invBands[k] (k = bin)
        Y = X.transpose(1, 2, 0) * mask  # [F, BINS, 2]
        w = np.fft.irfft(Y.transpose(2, 0, 1), n=NFFT, axis=-1) * s.win  # :197-209 (irfft drops DC/Nyquist imag as :195)
        ola = np.zeros((2, PADDED))
        for t in range(FRAMES): ola[:, t * HOP:t * HOP + NFFT] += w[:, t]  # :222-227
        a = PAD + E; o = ola * s.norm  # :229-
        out = o[:, a:a + BLOCK].copy()
        out[:, :OVERLAP] = s.tail * (1 - s.ramp) + out[:, :OVERLAP] * s.ramp  # :231-234 crossfade
        s.tail = o[:, a + BLOCK:a + BLOCK + OVERLAP].astype(np.float32)  # :241-244
        return out


def separate(st, mix):  # driver as spike/bench/stream_eval.mjs:56-63
    N = mix.shape[1]; nb = -(-(N + OVERLAP) // BLOCK); out = np.zeros((2, N), np.float32)
    for b in range(nb):
        blk = np.zeros((2, BLOCK), np.float32); seg = mix[:, b * BLOCK:min(N, (b + 1) * BLOCK)]; blk[:, :seg.shape[1]] = seg
        o = st.process(blk); u0 = b * BLOCK - OVERLAP
        lo, hi = max(0, u0), min(N, u0 + BLOCK); out[:, lo:hi] = o[:, lo - u0:hi - u0]
    return out


def clips(items):
    for it in items:
        d = pathlib.Path(it['dir']); mix, sr = sf.read(d / 'mixture.wav', dtype='float32'); voc, _ = sf.read(d / 'vocals.wav', dtype='float32'); assert sr == 44100
        a0 = int(it['start'] * sr); a1 = a0 + int(it['dur'] * sr)  # eval.py:77
        yield it['name'], mix.T[:, a0:a1].copy(), voc.T[:, a0:a1].copy()


def summarize(res):  # shared with the webgpu result file
    v = np.array(list(res.values())); return dict(mean=float(v.mean()), median=float(np.median(v)), n=len(v))


def paired(res):
    from scipy import stats
    b = {r['clip']: r['base'] for r in json.load(open(BASE))['rows'] if r['T'] == 96}
    k = [c for c in res if c in b]; d = np.array([res[c] - b[c] for c in k]); h = stats.t.ppf(0.975, len(d) - 1) * d.std(ddof=1) / np.sqrt(len(d))
    return dict(n=len(d), kim2_T96_mean=float(np.mean([b[c] for c in k])), delta=float(d.mean()), ci95=[float(d.mean() - h), float(d.mean() + h)])


if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('--n', type=int); a = ap.parse_args()
    meta = student_meta(); json.dump(meta, open(CACHE / 'student-meta.json', 'w'), separators=(',', ':'))
    items = json.loads(subprocess.check_output(['git', '-C', str(MAIN), 'show', 'feat/kim2-finetune:spike/finetune/eval_set.json']))
    so = ort.SessionOptions(); so.intra_op_num_threads = 4
    st = Stream(ort.InferenceSession(str(CACHE / 'duality.onnx'), so, providers=['CPUExecutionProvider']), meta)
    res = {}
    for i, (name, mix, voc) in enumerate(clips(items)):
        if a.n and i >= a.n: break
        if (voc ** 2).sum() < 1e-6: print('skip silent', name); continue  # eval.py:92
        res[name] = float(sdr(voc, separate(st, mix))); print(f'{name:40s} {res[name]:.3f}', flush=True)
    out = dict(per_song=res, **summarize(res), vs_kim2_T96=paired(res) if len(res) > 2 else None, geometry=dict(frames=FRAMES, block=BLOCK, overlap=OVERLAP, chunk=CHUNK))
    json.dump(out, open(HERE / 'results/short_student_py.json', 'w'), indent=1); print({k: v for k, v in out.items() if k != 'per_song'})
