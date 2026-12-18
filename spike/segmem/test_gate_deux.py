"""compare() must return the verdict keys on3/on5/off3/off5 for --geom both (per-song keys are off3s etc.).
Run: uv run --with numpy python -I spike/segmem/test_gate_deux.py   (torch and the model modules are stubbed)"""
import sys, types, tempfile, pathlib, json
for n in ('torch', 'segmem', 'models', 'eval_segmem', 'gate_verdict'):
    sys.modules[n] = types.ModuleType(n)
sys.modules['eval_segmem'].summ = lambda b, c: dict(n=len(b))
sys.modules['segmem'].HERE = pathlib.Path('.')
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import gate_deux as G

per = {f'song{i}': {f'{c}{g}s': 1.0 + i for c in ('on', 'off') for g in '35'} for i in range(3)}
d = dict(per_song=per)
with tempfile.TemporaryDirectory() as t:
    files = G.compare(d, d, t, ['3s', '5s'])
    assert set(files) == {'on3', 'on5', 'off3', 'off5'}, set(files)
    assert json.load(open(files['off5']))['cell'] == 'off5s' and files['off5'].name == 'off5s.json'
print('ok')
