"""Checks of eval_guitar_gap.py's chunker: (1) identity model returns the input, (2) same audio through the real GuitarStage (guitar_gap_parity.mjs,
ONNX fp16 on WebGPU in Chrome) and through the torch path. Writes scratch files into <dir> only.
  .venv/bin/python -I spike/segmem/guitar_gap_parity.py --data <musdb18hq/test> --dir <scratch> [--song NAME]"""
import argparse, json, pathlib, subprocess, sys
import numpy as np

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import eval_guitar_gap as E


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--data', required=True); ap.add_argument('--dir', required=True); ap.add_argument('--song', default='AM Contra - Heart Peripheral')
    a = ap.parse_args()
    out = pathlib.Path(a.dir); out.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(0)
    for c, block in E.BLOCKS.items():
        n = 3 * block + 1234
        x = rng.standard_normal((2, E.blocks_for(n, block) * block)).astype(np.float32)
        err = float(np.abs(E.stream(lambda y: y, x, block, n) - x[:, :n]).max())
        print(f'identity {c}: chunk {E.chunk_of(block)} block {block} max abs error {err:.2e}', flush=True)
        assert err < 1e-5
    d = pathlib.Path(a.data) / a.song
    n = 20 * E.SR
    x = E.cut(E.read(d, 'mixture') - E.read(d, 'vocals'), 30 * E.SR, 50 * E.SR)
    (out / 'in.f32').write_bytes(x.astype('<f4').tobytes())
    subprocess.run(['node', str(HERE / 'guitar_gap_parity.mjs'), str(out)], check=True)
    js = np.frombuffer((out / 'js.f32').read_bytes(), '<f4').reshape(2, -1)
    m = js.shape[1]
    run = E.becruily(E.torch.device('mps'))
    res = {}
    for c, block in E.BLOCKS.items():  # short and long are controls: the number must drop when the chunking differs
        need = E.blocks_for(m, block) * block
        y = E.stream(run, E.cut(x, 0, need) if need <= n else E.cut(E.read(d, 'mixture') - E.read(d, 'vocals'), 30 * E.SR, 30 * E.SR + need), block, m)
        res[c] = E.sdr(js, y)
    print(json.dumps(dict(song=a.song, compared_s=m / E.SR, sdr_torch_vs_guitarstage_db=res)))


if __name__ == '__main__':
    main()
