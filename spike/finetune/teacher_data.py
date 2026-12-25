"""Shared random-crop loader for teacher-distillation training (kara2 r2 now, a 9482 trainer later). No model imports.
  ds = TeacherCrops(teacher_dir=None, musdb_dir=None, bs=2, frames=(228, 718), hop=441, n_fft=2048, seed=0, sr=44100)
  ds[i] -> (mix[B,2,n], teacher[B,2,n], real[B,2,n], tmask[B], rmask[B], T)   n = (T-1)*hop (centred STFT gives n/hop+1 frames)
  Item i is a whole batch drawn from rng(seed, i): T uniform in [min(frames), max(frames)] when frames is a (lo, hi) pair, else
  random.choice from a longer list (probabilities `weights` if given, else uniform). Missing stems are zeros with mask 0. Same gain (+-6 dB) and channel swap on all stems.
Sources: (1) teacher_dir (one dir or a list of dirs): <dir>/targets.tsv (id, seconds, src_path; header optional) + <dir>/<id>/mixture.flac + vocals_teacher.flac.
(2) musdb_dir (MUSDB18-HQ train): <song>/mixture.wav + vocals.wav = real vocals. A teacher row whose src_path is a MUSDB mixture
(or whose id is the song folder name) is merged into that song (teacher mixture + teacher vocal + real vocal). MUSDB 'test' is refused.
n_fft only sets the minimum crop (n >= n_fft); crops shorter than a clip are zero-padded at the end."""
import pathlib
import numpy as np, soundfile as sf, torch


def _read(path, start, n):
    x, _ = sf.read(path, start=start, frames=n, dtype='float32', always_2d=True)
    x = x.T if x.shape[1] > 1 else np.repeat(x.T, 2, 0)
    return np.pad(x, ((0, 0), (0, n - x.shape[1])))


def _check_len(real, n):  # _read zero-pads short files, so a stub stem would train as silence (header read only)
    frames = sf.info(real).frames
    if frames < n: raise ValueError(f'real stem {real} has {frames} frames, its mixture {n}')


class TeacherCrops(torch.utils.data.Dataset):
    def __init__(self, teacher_dir=None, musdb_dir=None, bs=2, frames=(228, 718), hop=441, n_fft=2048, seed=0, sr=44100, weights=None, exclude=(), by_duration=False):
        assert teacher_dir or musdb_dir, 'need teacher_dir and/or musdb_dir'
        self.bs, self.frames, self.hop, self.n_fft, self.seed = bs, list(frames), hop, n_fft, seed
        self.weights = None if weights is None else np.asarray(weights, float) / np.sum(weights)  # P(T) for the list form; None = uniform
        exclude = set(exclude)  # song folder names kept out of training (hold-out)
        assert self.weights is None or len(self.weights) == len(self.frames)
        self.by_duration = by_duration  # True: song picked with P ~ its length (else uniform per item)
        self.items = []  # dict(mix, teacher|None, real|None, len)
        musdb, musdb_all = {}, set()
        if musdb_dir:
            md = pathlib.Path(musdb_dir); assert md.name != 'test', 'MUSDB test songs are never used for training'
            for p in sorted(md.iterdir()):
                if p.is_dir(): musdb_all.add(p.name)
                if p.name not in exclude and (p / 'mixture.wav').exists() and (p / 'vocals.wav').exists(): musdb[p.name] = p
            assert musdb, f'no MUSDB songs in {md}'
        merged = set()
        roots = [teacher_dir] if isinstance(teacher_dir, (str, pathlib.PurePath)) else list(teacher_dir or [])  # one or several target roots
        for td in map(pathlib.Path, roots):
            for line in open(td / 'targets.tsv'):
                f = line.rstrip('\n').split('\t')
                if len(f) < 3 or f[0] == 'id': continue
                id_, src = f[0], f[2]
                assert '/test/' not in src.replace('\\', '/'), f'test song in teacher targets: {src}'
                par = pathlib.PurePath(src.replace('\\', '/')).parent.name
                if (id_ in exclude or par in exclude) and (not musdb_all or id_ in musdb_all or par in musdb_all): continue  # hold-out only hits MUSDB songs
                m, t = td / id_ / 'mixture.flac', td / id_ / 'vocals_teacher.flac'
                if not (m.exists() and t.exists()): continue
                song = next((k for k, p in musdb.items() if k == id_ or str(p / 'mixture.wav') == src), None)
                real = None
                if song: real = musdb[song] / 'vocals.wav'; merged.add(song)
                self.items.append(dict(mix=m, teacher=t, real=real, len=sf.info(m).frames))
        for k, p in musdb.items():
            if k not in merged: self.items.append(dict(mix=p / 'mixture.wav', teacher=None, real=p / 'vocals.wav', len=sf.info(p / 'mixture.wav').frames))
        assert self.items, 'no usable items'
        for it in self.items:
            if it['real']: _check_len(it['real'], it['len'])
        L = np.array([max(1, it['len']) for it in self.items], float); self.p_item = L / L.sum() if by_duration else None

    def __len__(self): return 1 << 30

    def samples(self, T): return (T - 1) * self.hop

    def __getitem__(self, i):
        rng = np.random.default_rng((self.seed, i))
        T = int(rng.integers(self.frames[0], self.frames[1] + 1)) if len(self.frames) == 2 else int(rng.choice(self.frames, p=self.weights))
        n = max(self.samples(T), self.n_fft)
        M, Tt, R, tm, rm = [], [], [], [], []
        for _ in range(self.bs):
            it = self.items[int(rng.integers(len(self.items))) if self.p_item is None else int(rng.choice(len(self.items), p=self.p_item))]; st = int(rng.integers(max(1, it['len'] - n)))
            m = _read(it['mix'], st, n)
            t = _read(it['teacher'], st, n) if it['teacher'] else np.zeros_like(m)
            r = _read(it['real'], st, n) if it['real'] else np.zeros_like(m)
            g = 10 ** (rng.uniform(-6, 6) / 20); sw = rng.random() < 0.5
            M.append((m[::-1] if sw else m) * g); Tt.append((t[::-1] if sw else t) * g); R.append((r[::-1] if sw else r) * g)
            tm.append(float(it['teacher'] is not None)); rm.append(float(it['real'] is not None))
        c = lambda x: torch.from_numpy(np.ascontiguousarray(np.stack(x)))
        return c(M), c(Tt), c(R), torch.tensor(tm), torch.tensor(rm), T


SW_STEMS = ('bass', 'drums', 'other', 'vocals', 'guitar', 'piano')  # = ft_common.SW_STEMS (test_sw_teacher.py asserts it)


class SwCrops(torch.utils.data.Dataset):
    """sw 6-stem teacher crops. ds[i] -> (mix[B,2,n], tea[B,6,2,n], real[B,4,2,n], tmask[B], rmask[B], T), n = (T-1)*hop, T picked from `frames` (list, optional `weights`).
    teacher_dir: <dir>/targets.tsv (id, seconds, src_path) + <id>/mixture.flac + <stem>_teacher.flac for the 6 SW_STEMS (make_targets.py --sw).
    musdb_dir (MUSDB18-HQ train): real bass, drums, other, vocals (first 4 SW_STEMS) of song <id>; rmask 0 and zeros when absent. Same +-6 dB gain and 50% channel swap on mix, teacher and real.
    exclude = song folder names kept out (hold-out); MUSDB 'test' is refused."""
    def __init__(self, teacher_dir, musdb_dir=None, bs=2, frames=(143, 230), hop=512, seed=0, exclude=(), weights=None):
        self.bs, self.frames, self.hop, self.seed = bs, list(frames), hop, seed
        self.weights = None if weights is None else np.asarray(weights, float) / np.sum(weights)
        exclude = set(exclude); md = pathlib.Path(musdb_dir) if musdb_dir else None
        assert md is None or md.name != 'test', 'MUSDB test songs are never used for training'
        self.items = []
        for td in map(pathlib.Path, [teacher_dir] if isinstance(teacher_dir, (str, pathlib.PurePath)) else list(teacher_dir)):
            for line in open(td / 'targets.tsv'):
                f = line.rstrip('\n').split('\t')
                if len(f) < 3 or f[0] == 'id': continue
                id_, src = f[0], f[2]; assert '/test/' not in src.replace('\\', '/'), f'test song in teacher targets: {src}'
                if id_ in exclude: continue
                d = td / id_; tea = [d / f'{k}_teacher.flac' for k in SW_STEMS]
                if not (d / 'mixture.flac').exists() or not all(t.exists() for t in tea): continue
                real = [md / id_ / f'{k}.wav' for k in SW_STEMS[:4]] if md else []
                n = sf.info(d / 'mixture.flac').frames
                for r in real:
                    if r.exists(): _check_len(r, n)
                if not real or not all(r.exists() for r in real): real = None
                self.items.append(dict(mix=d / 'mixture.flac', teacher=tea, real=real, len=n))
        assert self.items, 'no usable sw teacher items'
        on = sum(it['real'] is not None for it in self.items); print(f'sw real loss: on for {on} songs, off for {len(self.items) - on}', flush=True)

    def __len__(self): return 1 << 30

    def __getitem__(self, i):
        rng = np.random.default_rng((self.seed, i))
        T = int(rng.choice(self.frames, p=self.weights)); n = (T - 1) * self.hop
        M, Tt, R, rm = [], [], [], []
        for _ in range(self.bs):
            it = self.items[int(rng.integers(len(self.items)))]; st = int(rng.integers(max(1, it['len'] - n)))
            m = _read(it['mix'], st, n); t = np.stack([_read(p, st, n) for p in it['teacher']])
            r = np.stack([_read(p, st, n) for p in it['real']]) if it['real'] else np.zeros((4, 2, n), np.float32)
            g = 10 ** (rng.uniform(-6, 6) / 20); sw = rng.random() < 0.5
            M.append((m[::-1] if sw else m) * g); Tt.append((t[:, ::-1] if sw else t) * g); R.append((r[:, ::-1] if sw else r) * g)
            rm.append(float(it['real'] is not None))
        c = lambda x: torch.from_numpy(np.ascontiguousarray(np.stack(x)).astype(np.float32))
        return c(M), c(Tt), c(R), torch.ones(self.bs), torch.tensor(rm), T
