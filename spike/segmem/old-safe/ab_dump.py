import pathlib, sys, numpy as np, onnxruntime as ort, soundfile as sf, torch
W = pathlib.Path('/Users/sriv/Space/worktrees/All-Mixer/segmem-old-safe')
sys.path.insert(0, str(W/'spike/segmem')); sys.path.insert(0, str(W/'spike/duality_ft'))
import duality_torch as dt
OUT = pathlib.Path(sys.argv[1]); N = 8
FR, BLOCK, HOP, NL = 166, 63488, 441, 6
CH = (FR-1)*HOP; K = CH-BLOCK; KEEP = -(-BLOCK//HOP)
mk = lambda p: ort.InferenceSession(str(p), providers=['CPUExecutionProvider'])
old = mk(W/'models-out/hf/v2/duality.onnx'); mem = mk(W/'models-out/duality-mem.onnx')
core = dt.load('cpu').eval()
songs = sorted((W/'.cache/musdb18hq/test').iterdir())[:2]
names = [f'cache_{t}_{i}' for t in 'kv' for i in range(NL)]
E = [np.zeros((60,0,512), np.float16)]*12
for si, song in enumerate(songs):
    d = OUT/f's{si}'; d.mkdir(parents=True, exist_ok=True)
    mix,_ = sf.read(song/'mixture.wav', start=44100*30, frames=BLOCK*N+K, dtype='float32'); mix = mix.T.copy()
    c = np.zeros((2,CH), np.float32); cache = E; kp = np.array([0], np.int64)
    mx = 0; mxon = 0
    for b in range(N):
        c[:, :K] = c[:, BLOCK:].copy() if b else 0; c[:, K:] = mix[:, b*BLOCK:(b+1)*BLOCK]
        with torch.no_grad(): x,_ = dt.core_features(core, torch.from_numpy(c)[None])
        x = x.numpy().astype(np.float32); x.tofile(d/f'x_{b}.f32')
        mo = old.run(None, {'x': x})[0]; mo.tofile(d/f'old_{b}.f32')
        me = mem.run(None, {'x': x, 'keep': kp, **dict(zip(names, E))})[0]; me.tofile(d/f'off_{b}.f32')
        o = mem.run(None, {'x': x, 'keep': np.array([KEEP if b else 0], np.int64), **dict(zip(names, cache))}); o[0].tofile(d/f'on_{b}.f32'); cache = o[1:]
        df = np.abs(mo-me).max(); mx = max(mx, df)
        mxon = max(mxon, np.abs(o[0]-me).max())
        print(song.name, b, 'cpu off-vs-old maxabs', df, 'bitident', np.array_equal(mo, me), 'on-vs-off', np.abs(o[0]-me).max(), 'caches', cache[0].shape, flush=True)
    print('SONG', si, song.name, 'CPU max abs diff', mx, 'on-vs-off max', mxon)
