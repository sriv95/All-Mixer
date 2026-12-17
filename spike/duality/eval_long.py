"""Long-window vocal SDR on the 50 MUSDB18-HQ test windows (spike/duality/eval_set.json = feat/kim2-finetune 6ad0f37 eval_set).
  .venv/bin/python -I spike/duality/eval_long.py kim2|student [--n N] [--out spike/duality/results/long_<m>.json]
kim2: UVR separate.py SeperateMDX.demix (master) L542-625: dim_t 256, chunk=hop*255=261120, trim=n_fft/2, gen=chunk-2*trim, step=chunk-n_fft ("Default"
  overlap), np.hanning window OLA / divider, strip trim, x compensate 1.009 (model_data.json 970b3f94...), first 3 bins zeroed (L630). STFT as spike/bench/export_kim2.py sep().
student: musetric/lab 64ab584 musetric_toolkit/separate_audio/mel_band_roformer_onnx_separator.py _chunk_size/_step_size/_demix (MIT): chunk=441*1100=485100 (11 s),
  step=min(8 s, chunk)=352800, tail-aligned last window, Hamming OLA / clamp(counter). fp32 torch core+STFT (full model forward == host encode/ORT core/decode).
  Not applied: lab's peak-normalise to 0.9 of the input (I/O step; SDR vs unscaled reference must not rescale).
sdr()/silent-skip/ort_sess copied from feat/kim2-finetune spike/finetune/eval.py:42,92,100."""
import argparse, json, pathlib, sys, time
import numpy as np, onnx, onnxruntime as ort, soundfile as sf, torch, yaml
from safetensors.torch import load_file

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
KIM = pathlib.Path('/Users/sriv/Space/worktrees/All-Mixer/kim2-finetune/.cache/models/Kim_Vocal_2.onnx')  # same file eval.py kt.SRC points at (not in this worktree)
NFFT, HOP, BINS, COMP = 7680, 1024, 3072, 1.009
torch.set_num_threads(4)


def sdr(ref, est): return 10 * np.log10((ref ** 2).sum() / (((ref - est) ** 2).sum() + 1e-12))


def ort_sess(path):
    m = onnx.load(str(path))
    for t in list(m.graph.input) + list(m.graph.output): t.type.tensor_type.shape.dim[3].dim_param = 'frames'
    del m.graph.value_info[:]
    o = ort.SessionOptions(); o.intra_op_num_threads = 4
    return ort.InferenceSession(m.SerializeToString(), o, providers=['CPUExecutionProvider'])


def kim2_fn():
    sess, win = ort_sess(KIM), torch.hann_window(NFFT)
    T = 256; trim = NFFT // 2; chunk = HOP * (T - 1); gen = chunk - 2 * trim

    def run(seg):  # [2, chunk] -> [2, chunk]
        s = torch.stft(torch.from_numpy(seg), NFFT, HOP, window=win, center=True, return_complex=True)
        x = torch.view_as_real(s).permute(0, 3, 1, 2).reshape(4, NFFT // 2 + 1, T)[:, :BINS].clone()
        x[:, :3] = 0  # UVR zeroes the first 3 bins
        y = torch.from_numpy(sess.run(None, {'input': x[None].numpy()})[0][0])
        y = torch.cat([y, torch.zeros(4, NFFT // 2 + 1 - BINS, T)], 1).reshape(2, 2, -1, T).permute(0, 2, 3, 1).contiguous()
        return torch.istft(torch.view_as_complex(y), NFFT, HOP, window=win, center=True, length=chunk).numpy()

    def demix(mix):
        n = mix.shape[1]; pad = gen - n % gen
        m = np.concatenate([np.zeros((2, trim), 'float32'), mix, np.zeros((2, pad), 'float32')], 1)
        step = chunk - NFFT
        res = np.zeros((2, m.shape[1]), 'float32'); div = np.zeros_like(res)
        for i in range(0, m.shape[1], step):
            end = min(i + chunk, m.shape[1]); k = end - i
            part = np.concatenate([m[:, i:end], np.zeros((2, chunk - k), 'float32')], 1)
            w = np.hanning(k)[None]
            res[:, i:end] += run(part)[:, :k] * w; div[:, i:end] += w
        return (res / div)[:, trim:-trim][:, :n] * COMP
    return demix


def student_fn():
    sys.path.insert(0, str(HERE))
    from pooled_mel_band_roformer import PooledMelBandRoformer
    cache = pathlib.Path('/Users/sriv/Space/Repos/All-Mixer/.cache/duality')
    m = PooledMelBandRoformer(**yaml.safe_load(open(cache / 'config.yaml'))['model'])
    m.load_state_dict(load_file(cache / 'model.safetensors'), strict=True); m.eval()
    chunk = 441 * (1101 - 1); step = min(8 * 44100, chunk); win = torch.hamming_window(chunk)

    def demix(mix):
        x = torch.from_numpy(mix); n = x.shape[1]
        res, cnt = torch.zeros_like(x), torch.zeros_like(x)
        with torch.no_grad():
            for i in range(0, n, step):
                if i + chunk > n: s, L = (n - chunk, chunk) if n >= chunk else (0, n)
                else: s, L = i, chunk
                part = x[:, s:s + L]
                if L < chunk: part = torch.nn.functional.pad(part, (0, chunk - L))
                y = m(part[None])[0][:, :L]
                res[:, s:s + L] += y * win[:L]; cnt[:, s:s + L] += win[:L]
        return (res / cnt.clamp(min=1e-10)).numpy()
    return demix


if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('model', choices=['kim2', 'student']); ap.add_argument('--n', type=int); ap.add_argument('--out')
    a = ap.parse_args()
    demix = kim2_fn() if a.model == 'kim2' else student_fn()
    per = {}
    for i, it in enumerate(json.load(open(HERE / 'eval_set.json'))):
        if a.n and i >= a.n: break
        d = pathlib.Path(it['dir']); mix, sr = sf.read(d / 'mixture.wav' if (d / 'mixture.wav').exists() else d / 'mix.wav', dtype='float32'); voc, _ = sf.read(d / 'vocals.wav', dtype='float32')
        assert sr == 44100
        a0 = int(it['start'] * sr); a1 = a0 + int(it['dur'] * sr); mix, voc = mix.T[:, a0:a1].copy(), voc.T[:, a0:a1].copy()
        if (voc ** 2).sum() < 1e-6: print('skip silent', it['name']); continue
        t0 = time.time(); per[it['name']] = float(sdr(voc, demix(mix)))
        print(f"{it['name']:40s} {per[it['name']]:7.3f} dB  {time.time() - t0:.1f}s", flush=True)
    v = np.array(list(per.values()))
    r = dict(model=a.model, n=len(v), mean=float(v.mean()), median=float(np.median(v)), sdr=per)
    print('n', r['n'], 'mean', r['mean'], 'median', r['median'])
    if a.out: json.dump(r, open(a.out, 'w'), indent=1)
