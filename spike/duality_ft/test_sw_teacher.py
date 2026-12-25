"""sw teacher targets + dataset checks (plain asserts, also pytest): .venv/bin/python -I spike/duality_ft/test_sw_teacher.py
Synthetic 3-song MUSDB-like tree; the 2-step CPU train smoke loads the 700 MB sw checkpoint (skipped when missing)."""
import contextlib, io, pathlib, subprocess, sys, tempfile
import numpy as np, soundfile as sf, torch

HERE = pathlib.Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / 'finetune')]
import ft_common as fc
import make_targets as mt
import teacher_data as tdat

SR = 44100
SONGS = ('Song A', fc.VALID14[0], 'Song C')


def _noise(n, seed): return (np.random.default_rng(seed).standard_normal((n, 2)) * 0.1).astype(np.float32)


def _musdb(root, n=SR):  # root/train/<song>/{mixture,bass,drums,other,vocals}.wav
    tr = root / 'train'
    for si, s in enumerate(SONGS):
        (tr / s).mkdir(parents=True)
        for k, f in enumerate(('mixture', 'bass', 'drums', 'other', 'vocals')): sf.write(tr / s / f'{f}.wav', _noise(n, si * 10 + k), SR, subtype='FLOAT')
    return tr


class FakeSw(torch.nn.Module):  # stem k = (k + 1) * input: demix must keep stem order and length
    def forward(self, x): return torch.stack([(k + 1) * x for k in range(6)], 1)


def test_stems_match():
    assert mt.SW_STEMS == tdat.SW_STEMS == fc.SW_STEMS and mt.SW_CHUNK == 588800


def test_demix_sw_shape_and_order():
    n = 3 * SR; mix = _noise(n, 1).T.copy(); y = mt.demix_sw(FakeSw(), mix, 'cpu', chunk=44100)  # chunked: OLA of exact scaled copies is exact
    assert y.shape == (6, 2, n), y.shape
    for k in range(6): assert np.allclose(y[k], (k + 1) * mix, atol=1e-4), k
    y2 = mt.demix_sw(FakeSw(), mix[:, :1000], 'cpu', chunk=44100); assert y2.shape == (6, 2, 1000)  # shorter than one chunk


def test_run_sw_files_and_resume():
    with tempfile.TemporaryDirectory() as td:
        td = pathlib.Path(td); tr = _musdb(td); items = mt.musdb_items(tr, False); assert [i for i, _ in items] == sorted(SONGS)
        out = td / 'out'; mt.demix_sw.__defaults__ = (44100,)  # small chunk for the fake model
        c, a = mt.run_sw(items[:1], out, FakeSw(), 'cpu'); d = out / items[0][0]
        for f in ['mixture'] + [f'{k}_teacher' for k in mt.SW_STEMS]:
            x, sr = sf.read(d / f'{f}.flac', dtype='float32'); assert sr == SR and x.shape == (SR, 2) and sf.info(d / f'{f}.flac').subtype == 'PCM_24', f
        assert len((out / 'targets.tsv').read_text().splitlines()) == 2
        c2, _ = mt.run_sw(items[:1], out, FakeSw(), 'cpu'); assert c2 == 0 and len((out / 'targets.tsv').read_text().splitlines()) == 2
        mt.demix_sw.__defaults__ = (mt.SW_CHUNK,)


def test_holdout_and_test_refused():
    with tempfile.TemporaryDirectory() as td:
        td = pathlib.Path(td); tr = _musdb(td)
        assert fc.VALID14[0] not in [i for i, _ in mt.musdb_items(tr, True)] and len(mt.musdb_items(tr, True)) == 2 and len(mt.musdb_items(tr, False)) == 3
        (td / 'test').mkdir()
        try: mt.musdb_items(td / 'test', False)
        except AssertionError: pass
        else: raise AssertionError('test split accepted')
        try: tdat.SwCrops(td, td / 'test')
        except AssertionError: pass
        else: raise AssertionError('SwCrops accepted test musdb')


def _targets(td, tr, n=SR):  # teacher dir where stem k of every song is the constant-scaled mixture (k+1)*mix, so augmentation is checkable
    out = td / 'tea'
    for s in SONGS:
        (out / s).mkdir(parents=True); mix = sf.read(tr / s / 'mixture.wav', dtype='float32')[0]
        sf.write(out / s / 'mixture.flac', mix, SR, subtype='PCM_24'); mix = sf.read(out / s / 'mixture.flac', dtype='float32')[0]
        for k, name in enumerate(tdat.SW_STEMS): sf.write(out / s / f'{name}_teacher.flac', np.clip((k + 1) * mix * 0.1, -1, 1), SR, subtype='PCM_24')
    (out / 'targets.tsv').write_text('id\tseconds\tsrc_path\n' + ''.join(f'{s}\t1.0\t{tr / s / "mixture.wav"}\n' for s in SONGS))
    return out


def test_dataset_shapes_holdout_and_augmentation():
    with tempfile.TemporaryDirectory() as td:
        td = pathlib.Path(td); tr = _musdb(td); tea = _targets(td, tr)
        ds = tdat.SwCrops(tea, tr, bs=2, frames=fc.SW_APP_FRAMES[:1] + [20], hop=fc.SW_HOP, seed=3, exclude=fc.VALID14); assert len(ds.items) == 2
        assert all(fc.VALID14[0] not in str(it['mix']) for it in ds.items)
        seen = set()
        for i in range(12):
            mix, t, r, tm, rm, T = ds[i]; n = (T - 1) * fc.SW_HOP; seen.add(T)
            assert T in (fc.SW_APP_FRAMES[0], 20) and n <= SR + 512 * 100
            assert mix.shape == (2, 2, n) and t.shape == (2, 6, 2, n) and r.shape == (2, 4, 2, n) and tm.tolist() == [1, 1] and rm.tolist() == [1, 1]
            for b in range(2):  # teacher stem k = (k+1)*0.1*mix and real stem k is the plain source: the same gain and swap must hit all three
                for k in range(6): assert torch.allclose(t[b, k], 0.1 * (k + 1) * mix[b], atol=3e-5 + 1e-4 * float(mix[b].abs().max())), (i, b, k)
                assert r[b].abs().max() > 0
        assert seen == {fc.SW_APP_FRAMES[0], 20}
        a, b_ = ds[5], ds[5]; assert all(torch.equal(x, y) for x, y in zip(a[:5], b_[:5]))  # deterministic per item


def test_short_real_stem_raises():  # 96-byte stub stems were zero-padded into silent real targets
    with tempfile.TemporaryDirectory() as td:
        td = pathlib.Path(td); tr = _musdb(td); tea = _targets(td, tr)
        def refused(make, name):
            try: make()
            except ValueError as e: assert name in str(e), e; return
            raise AssertionError(f'short {name} accepted')
        sf.write(tr / 'Song C' / 'drums.wav', _noise(1, 0), SR, subtype='FLOAT')
        refused(lambda: tdat.SwCrops(tea, tr), str(tr / 'Song C' / 'drums.wav'))
        (tr / 'Song C' / 'bass.wav').unlink()  # a missing stem must not hide a short one
        refused(lambda: tdat.SwCrops(tea, tr), str(tr / 'Song C' / 'drums.wav'))
        sf.write(tr / 'Song A' / 'vocals.wav', _noise(1, 0), SR, subtype='FLOAT')
        refused(lambda: tdat.TeacherCrops(musdb_dir=tr), str(tr / 'Song A' / 'vocals.wav'))


def test_real_loss_count_printed():  # a missing stem file turns that song's real loss off, and the loader says how many
    with tempfile.TemporaryDirectory() as td:
        td = pathlib.Path(td); tr = _musdb(td); tea = _targets(td, tr); (tr / 'Song C' / 'other.wav').unlink()
        out = io.StringIO()
        with contextlib.redirect_stdout(out): ds = tdat.SwCrops(tea, tr)
        assert sum(it['real'] is None for it in ds.items) == 1
        assert out.getvalue().splitlines() == ['sw real loss: on for 2 songs, off for 1'], out.getvalue()


def test_swap_consistency_exact():  # channel 0 of mix is ramp, channel 1 is -ramp: after a swap every stem carries the same sign pattern as the mix
    with tempfile.TemporaryDirectory() as td:
        td = pathlib.Path(td); tr = td / 'train'; out = td / 'tea'; s = 'S'; n = SR; ramp = np.linspace(0.05, 0.5, n, dtype=np.float32); x = np.stack([ramp, -ramp], 1)
        (tr / s).mkdir(parents=True); (out / s).mkdir(parents=True)
        for f in ('bass', 'drums', 'other', 'vocals'): sf.write(tr / s / f'{f}.wav', x, SR, subtype='FLOAT')
        sf.write(out / s / 'mixture.flac', x, SR, subtype='PCM_24')
        for name in tdat.SW_STEMS: sf.write(out / s / f'{name}_teacher.flac', x, SR, subtype='PCM_24')
        (out / 'targets.tsv').write_text(f'{s}\t1.0\t{tr / s / "mixture.wav"}\n')
        ds = tdat.SwCrops(out, tr, bs=1, frames=[40], seed=0); sw = nsw = 0
        for i in range(40):
            mix, t, r, *_ = ds[i]; a = mix[0, 0]; sgn = 1 if a.sum() > 0 else -1; sw += sgn < 0; nsw += sgn > 0
            assert torch.allclose(t[0, :, 0], a.expand(6, -1), atol=1e-4 * float(a.abs().max()) + 1e-5) and torch.allclose(r[0, :, 0], a.expand(4, -1), atol=1e-4 * float(a.abs().max()) + 1e-5), i
            assert torch.allclose(mix[0, 1], -a)
            g = float(a.abs().max()); assert 0.05 * 10 ** (-6 / 20) - 1e-3 <= g <= 0.5 * 10 ** (6 / 20) + 1e-3
        assert sw > 5 and nsw > 5, (sw, nsw)


def test_train_smoke_cpu():  # 2 optimizer steps, 20 frames, CPU: shapes of the sw dataset meet sw_distill_loss through the real CLI
    try: fc.sw_ckpt()
    except FileNotFoundError: print('skip: no sw checkpoint'); return
    with tempfile.TemporaryDirectory() as td:
        td = pathlib.Path(td); tr = _musdb(td, 2 * SR); tea = _targets(td, tr, 2 * SR); out = td / 'run'
        r = subprocess.run([sys.executable, '-I', str(HERE / 'train_duality.py'), '--model', 'sw', '--teacher-dir', str(tea), '--musdb', str(tr), '--out', str(out), '--steps', '2', '--bs', '1', '--accum', '1',
                            '--frames', '20', '--eval-clips', '0', '--workers', '0', '--device', 'cpu', '--holdout'], capture_output=True, text=True, timeout=900)
        assert r.returncode == 0, r.stdout[-1500:] + r.stderr[-1500:]
        assert 'items 2' in r.stdout, r.stdout[-800:]


if __name__ == '__main__':
    for k, v in sorted(globals().items()):
        if k.startswith('test_'): v(); print('ok', k)
