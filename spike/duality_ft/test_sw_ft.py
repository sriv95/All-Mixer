"""sw fine-tune checks (plain asserts, also collected by pytest): .venv/bin/python -I spike/duality_ft/test_sw_ft.py
Cheap ones always run; the forward+loss step loads the 700 MB sw checkpoint (skipped when it is missing)."""
import pathlib, sys
import torch

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import ft_common as fc
import train_duality as td


def test_unknown_model_raises():
    for bad in ('sww', '', 'Deux', None):
        try: fc.load_core(bad, 'cpu')
        except ValueError: continue
        raise AssertionError(f'load_core({bad!r}) did not raise ValueError')


def test_sw_frames():  # exact sw geometry: 3 s / 5 s eval (models.py GEOMS) and app planRof at hop 512 (baseMs 702 and 400)
    for f in (143, 230, 153, 254, 186, 309): assert f in fc.SW_APP_FRAMES, f
    assert fc.SW_APP_FRAMES == sorted(set(fc.SW_APP_FRAMES))
    sys.path.insert(0, str(HERE.parent / 'segmem')); import models as M
    assert M.GEOMS['3s'][2] in fc.SW_APP_FRAMES and M.GEOMS['5s'][2] == 230
    assert (230 - 1) * 512 == 117248 and (143 - 1) * 512 == 72704  # RESULTS.md Geometry table
    assert list(fc.SW_STEMS) == M.SW_STEMS and td.SW_STEPS == 5400


def test_sw_train_has_no_dropout():  # yaml says 0.1; in a 100-step A/B that alone lost 1.1 dB against shipped. Needs the sw checkpoint (skipped when missing)
    try: fc.sw_ckpt()
    except FileNotFoundError: print('skip: no sw checkpoint'); return
    core = fc.load_core('sw', torch.device('cpu')); core.train()
    drops = [(n, m.p) for n, m in core.named_modules() if isinstance(m, torch.nn.Dropout)]
    att = [(n, m.dropout) for n, m in core.named_modules() if type(m).__name__ == 'Attend']  # .dropout = dropout_p of the flash path
    assert drops and att, 'no dropout / attention modules found'
    bad = [(n, p) for n, p in drops + att if p != 0]
    assert not bad, f'{len(bad)} active dropout sites, first {bad[0]}'


def test_sw_step_6_stems():  # every stem gets a gradient; shapes [B,6,2,n]
    try: fc.sw_ckpt()
    except FileNotFoundError: print('skip: no sw checkpoint'); return
    core = fc.load_core('sw', torch.device('cpu')); core.train()
    T = 20; n = (T - 1) * fc.SW_HOP; g = torch.Generator().manual_seed(0)
    mix = torch.randn(1, 2, n, generator=g) * 0.1; tea = torch.randn(1, 6, 2, n, generator=g) * 0.1; real = torch.zeros(1, 6, 2, n); real[:, :4] = torch.randn(1, 4, 2, n, generator=g) * 0.1
    x, st = fc.sw_features(core, mix); assert x.shape[-1] == 4100 and st.shape[1] == 2050
    est = fc.sw_apply_masks(core, st, core(x).float()); assert est.shape[:3] == (1, 6, 2), est.shape
    loss = td.train_step(core, (mix, tea, real, torch.ones(1), torch.ones(1), T), torch.device('cpu'), 1, False)
    assert torch.isfinite(loss) and loss > 0
    assert all(any(p.grad is not None and p.grad.abs().sum() > 0 for p in core.m.mask_estimators[i].parameters()) for i in range(6)), 'a stem got no gradient'
    try: td.sw_distill_loss(est[:, :1], tea[:, :1], real, torch.ones(1), torch.ones(1))
    except AssertionError: pass
    else: raise AssertionError('vocals-only teacher must be refused')


if __name__ == '__main__':
    for k, v in list(globals().items()):
        if k.startswith('test_'): v(); print('ok', k)
