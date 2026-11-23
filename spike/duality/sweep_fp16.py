"""NaN/Inf + SDR sweep of Duality ONNX models on MUSDB18-HQ test windows (independent chunks, no streaming).
Usage: .venv/bin/python spike/duality/sweep_fp16.py OUT.jsonl [windows_per_song=2]
Models: v2 fp16 (hf/v2), base fp16, base fp32 (teacher_fixed.onnx, reference). Frames 162/250/400, ORT CPU.
Input/output layout = src/ml/roformer.ts (torch.stft 2048/441 centre reflect, masks averaged per bin, istft).
Record: nan = any non-finite output value, sdr_t = SDR of vocal est vs target, sdr_ref = vs base fp32 est, sdr_mix = est vs mixture (high = leak)."""
import json, sys, glob, os
import numpy as np, soundfile as sf, torch, onnxruntime as ort
R = '/Users/sriv/Space/Repos/All-Mixer/'
M = {'v2_fp16': R + 'models-out/hf/v2/duality.onnx', 'base_fp16': R + 'models-out/duality-base-v1.onnx',
     'base_fp32': R + 'models-out/duality-teacher/teacher_fixed.onnx'}
meta = json.load(open(R + 'models-out/duality-meta.json'))
sel = torch.tensor(meta['sel']); inv = 1 / torch.tensor(meta['bands'], dtype=torch.float32).clamp(min=1e-8)
S = {k: ort.InferenceSession(v, providers=['CPUExecutionProvider']) for k, v in M.items()}
win = torch.hann_window(2048)

def sdr(e, t):
    d = np.sum(t ** 2)
    return None if d < 1e-6 else float(10 * np.log10(d / (np.sum((t - e) ** 2) + 1e-12)))

def run(sess, x):  # x [2, C] -> masks, vocal estimate [2, C]
    sp = torch.stft(x, 2048, 441, window=win, return_complex=True)  # [2, bins, F]
    F = sp.shape[-1]
    ri = torch.view_as_real(sp).permute(2, 1, 0, 3).reshape(F, 1025 * 2, 2)  # [F, bin*2+ch, re/im]
    inp = ri[:, sel].reshape(1, F, -1).numpy().astype(np.float32)
    m = sess.run(None, {'x': inp})[0].astype(np.float32)
    nan = not np.isfinite(m).all()
    m = torch.from_numpy(m).reshape(F, -1, 2)
    return nan, float(np.abs(inp).max()), m, sp, F

def synth(m, sp, F):
    acc = torch.zeros(F, 2050, 2); acc.index_add_(1, sel, m)
    mc = torch.view_as_complex(acc.reshape(F, 1025, 2, 2).contiguous()) * inv[None, :, None]
    y = sp * mc.permute(2, 1, 0)
    return torch.istft(y, 2048, 441, window=win, length=(F - 1) * 441).numpy()

songs = sorted(glob.glob(R + '.cache/musdb18hq/test/*'))
nw = int(sys.argv[2]) if len(sys.argv) > 2 else 2
with open(sys.argv[1], 'w') as fo:
    for si, d in enumerate(songs):
        n = sf.info(d + '/mixture.wav').frames
        for w in range(nw):
            for F in (162, 250, 400):
                C = (F - 1) * 441
                st = int(min(30 + 45 * w, max(0, n / 44100 - 6)) * 44100)
                mix = sf.read(d + '/mixture.wav', start=st, frames=C, dtype='float32')[0].T
                voc = sf.read(d + '/vocals.wav', start=st, frames=C, dtype='float32')[0].T
                if mix.shape[1] < C: continue
                outs = {}; rec = {'song': os.path.basename(d), 'w': w, 'F': F}
                for k, s in S.items():
                    nan, mx, m, sp, FF = run(s, torch.from_numpy(mix))
                    e = synth(torch.nan_to_num(m, nan=0.0, posinf=0, neginf=0), sp, FF) if nan else synth(m, sp, FF)
                    outs[k] = e
                    rec[k] = {'nan': nan, 'maxin': mx, 'sdr_t': sdr(e, voc), 'sdr_mix': sdr(e, mix)}
                for k in ('v2_fp16', 'base_fp16'): rec[k]['sdr_ref'] = sdr(outs[k], outs['base_fp32'])
                fo.write(json.dumps(rec) + '\n'); fo.flush()
        print(si, os.path.basename(d), flush=True)
