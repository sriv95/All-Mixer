"""Same model input, different arithmetic: splits the parity number of guitar_gap_parity.py into chunking and model parts.
Run guitar_gap_parity.py first with the same --dir (its in.f32, js.f32, js_x.f32, js_m.f32 are read here).
  .venv/bin/python -I spike/segmem/guitar_gap_identity.py --data <musdb18hq/test, read only> --dir <scratch> --song NAME
Reference: the checkpoint's own torch fp32 model. Every SDR is in dB against it, over the stitched output."""
import argparse, functools, importlib.util, json, pathlib, sys
import numpy as np, torch, yaml

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE)); sys.path.insert(0, str(HERE.parent / 'bench'))
import eval_guitar_gap as E


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', required=True); ap.add_argument('--dir', required=True); ap.add_argument('--song', required=True)
    a = ap.parse_args()
    d, song = pathlib.Path(a.dir), pathlib.Path(a.data) / a.song
    from audio_separator.separator.uvr_lib_v5.roformer import mel_band_roformer as mbr
    norm0 = mbr.RMSNorm.forward
    spec = importlib.util.spec_from_file_location('export_roformer', ROOT / 'scripts/export-roformer.py')
    X = importlib.util.module_from_spec(spec); spec.loader.exec_module(X)  # replaces RMSNorm.forward
    norm1 = mbr.RMSNorm.forward
    cache = ROOT / '.cache/models'
    cfg = yaml.unsafe_load(open(cache / 'guitar-config_guitar_becruily.yaml'))
    if not cfg['model'].get('linear_transformer_depth'):
        cfg['model'].pop('linear_transformer_depth', None)
    mbr.MaskEstimator = functools.partial(mbr.MaskEstimator, mlp_expansion_factor=cfg['model'].get('mlp_expansion_factor', 4))
    m = mbr.MelBandRoformer(**cfg['model'])
    sd = torch.load(cache / 'becruily_guitar.ckpt', map_location='cpu', weights_only=False)  # trusted local file
    m.load_state_dict(sd.get('state_dict', sd), strict=True)
    m.eval()
    core = X.Core(m, 0).eval()

    x = np.frombuffer((d / 'in.f32').read_bytes(), '<f4').reshape(2, -1)
    js = np.frombuffer((d / 'js.f32').read_bytes(), '<f4').reshape(2, -1)
    block, n = E.BLOCKS['app'], js.shape[1]
    C, nb = E.chunk_of(block), E.blocks_for(n, block)
    buf = np.concatenate([np.zeros((2, C - block), np.float32), x[:, :nb * block]], 1)
    chunks = [torch.from_numpy(buf[:, b * block:b * block + C].copy()) for b in range(nb)]
    frames, idx, nbands = 1 + C // E.HOP, m.freq_indices.clone(), m.num_bands_per_freq.clone()  # before core.half().to(mps) moves them
    win = torch.hann_window(2048)
    specs = [torch.view_as_real(torch.stft(c, 2048, E.HOP, 2048, win, return_complex=True)).permute(1, 0, 2, 3).reshape(2050, frames, 2) for c in chunks]  # (bin, channel) interleaved
    xs = [s[idx].permute(1, 0, 2).reshape(1, frames, -1) for s in specs]
    jx = torch.from_numpy(np.fromfile(d / 'js_x.f32', '<f4').reshape(nb, 1, frames, -1).copy())
    jm = torch.from_numpy(np.fromfile(d / 'js_m.f32', '<f4').reshape(nb, 1, frames, -1).copy())
    out = dict(song=a.song, chunk=C, frames=frames, runs=nb)
    out['model_input_app_vs_torch_stft_sdr'] = E.sdr(torch.stack(xs).numpy(), jx.numpy())

    def audio(mask, b):  # the part of MelBandRoformer.forward after the mask estimator
        s = torch.view_as_complex(specs[b].contiguous())
        v = torch.view_as_complex(mask.reshape(frames, -1, 2).permute(1, 0, 2).contiguous().float())
        summed = torch.zeros_like(s).index_add_(0, idx, v)
        s = s * summed / nbands.repeat_interleave(2).clamp(min=1e-8)[:, None]
        return torch.istft(s.reshape(1025, 2, frames).permute(1, 0, 2), 2048, E.HOP, 2048, win).numpy()

    def stitch(masks):
        it = iter([audio(mk, b) for b, mk in enumerate(masks)])
        return E.stream(lambda _: next(it), x[:, :nb * block], block, n)

    masks = {}
    with torch.no_grad():
        mbr.RMSNorm.forward = norm0
        masks['torch_fp32'] = [core(v) for v in jx]
        full = E.stream(lambda y: m(torch.from_numpy(np.ascontiguousarray(y))[None])[0].numpy().reshape(2, -1), x[:, :nb * block], block, n)
        mbr.RMSNorm.forward = norm1
        masks['torch_fp32_export_norm'] = [core(v) for v in jx]
        import onnxruntime as ort
        sess = ort.InferenceSession(str(ROOT / 'models-out/guitar.onnx'), providers=['CPUExecutionProvider'])
        masks['onnx_fp16_cpu'] = [torch.from_numpy(sess.run(None, {'x': v.numpy()})[0]) for v in jx]
        core.half().to('mps')
        masks['torch_fp16_export_norm_mps'] = [core(v.half().to('mps')).float().cpu() for v in jx]
    masks['app_onnx_fp16_webgpu'] = list(jm)
    ys = {k: stitch(v) for k, v in masks.items()}
    ref = ys['torch_fp32']
    out['synthesis_check_full_forward_sdr'] = E.sdr(full, ref)
    out['app_stitched_in_torch_vs_guitarstage_sdr'] = E.sdr(js, ys['app_onnx_fp16_webgpu'])
    out['sdr_vs_torch_fp32'] = {k: E.sdr(ref, y) for k, y in ys.items() if k != 'torch_fp32'}
    out['sdr_guitarstage_vs'] = {k: E.sdr(js, y) for k, y in ys.items() if k in ('torch_fp32', 'torch_fp32_export_norm', 'onnx_fp16_cpu')}

    a0 = 30 * E.SR
    acc = E.cut(E.read(song, 'mixture') - E.read(song, 'vocals'), a0, a0 + n)
    assert np.allclose(acc, x[:, :n]), 'in.f32 is not this song at 30 s'
    out['guitar_level_db'] = E.db(E.rms(ref), E.rms(acc))
    out['error_level_db'] = E.db(E.rms(js - ref), E.rms(acc))
    out['per_second'] = []
    for s in range(0, n, E.SR):
        k = slice(s, min(s + E.SR, n))
        out['per_second'].append([s // E.SR, round(E.sdr(ref[:, k], js[:, k]), 1), round(E.db(E.rms(ref[:, k]), E.rms(acc[:, k])), 1), round(E.db(E.rms(js[:, k] - ref[:, k]), E.rms(acc[:, k])), 1)])
    print(json.dumps(out))
    print('block boundaries (s):', [round((b * block - E.OVERLAP) / E.SR, 2) for b in range(1, nb)])


if __name__ == '__main__':
    main()
