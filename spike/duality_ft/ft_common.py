"""Shared by train_duality.py and pick_snapshot.py: deux core loader and the MUSDB validation holdout."""
import pathlib, subprocess, sys
import torch, yaml
from einops import rearrange

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import duality_torch as dt

# Holdout: all 14 standard MUSDB18 validation-split songs (sigsep-mus-db musdb/configs/mus.yaml validation_tracks). Restored from 19d6a48:spike/duality_ft/duality_mem.py.
# All are in MUSDB 'train', none in 'test' (spike/finetune/eval_set.json is the 50 test songs). --holdout keeps them out of the sampler; pick_snapshot.py scores whole songs.
VALID14 = ('Actions - One Minute Smile', 'Clara Berry And Wooldog - Waltz For My Victims', 'Johnny Lokke - Promises & Lies', 'Patrick Talbot - A Reason To Leave', 'Triviul - Angelsaint', 'Alexander Ross - Goodbye Bolero', 'Fergessen - Nos Palpitants',
           'Leaf - Summerghost', 'Skelpolu - Human Mistakes', 'Young Griffo - Pennies', 'ANiMAL - Rockshow', 'James May - On The Line', 'Meaxic - Take A Step', 'Traffic Experiment - Sirens')
assert len(VALID14) == 14 and len(set(VALID14)) == 14, f'VALID14 must be 14 unique songs, got {len(VALID14)}'  # a missing comma merges two names


def deux_dir():  # same lookup as spike/finetune/make_targets.py MODELS (main checkout's .cache/models, found through the git common dir so worktrees work), then this tree's own
    common = subprocess.run(['git', '-C', str(HERE), 'rev-parse', '--git-common-dir'], capture_output=True, text=True).stdout.strip()
    cands = ([(pathlib.Path(common).resolve().parent / '.cache/models')] if common else []) + [dt.ROOT / '.cache/models']
    return next((p for p in cands if (p / 'becruily_deux.ckpt').exists()), cands[-1])


SW_STEMS = ('bass', 'drums', 'other', 'vocals', 'guitar', 'piano')  # model output order (spike/segmem/models.py SW_STEMS, scripts/export-roformer.py)
SW_HOP = 512
SW_REAL_STEMS = 4  # MUSDB has real bass, drums, other, vocals (indices 0-3); guitar and piano have teacher targets only
# sw crop sizes, hop 512: same seconds range as deux APP_FRAMES [112, 166, 206, 276, 343] (chunk = (frames - 1) * hop samples).
# 97 = deux 112 (2 s default) at hop 512; 143 / 230 = sw eval geometry 3 s / 5 s (models.py GEOMS third field, eval_segmem.py:68, RESULTS.md Geometry table; chunk 72704 / 117248);
# 153 / 254 = planRof(3 s / 5 s, baseMs 702, hop 512) and 186 / 309 = baseMs 400 (src/ml/rof-plan.ts, bun-run); the app picks its sw frames from planRof, so those are the shipped counts.
SW_APP_FRAMES = [97, 143, 153, 186, 230, 254, 309]


class SwCore(torch.nn.Module):  # BSRoformer sw (6 stems): forward = BsCore of scripts/export-roformer.py, masks [B, T, 6 * 4100] stem after stem (plain cat: no ONNX limit in training)
    def __init__(s, m): super().__init__(); s.m = m

    def forward(s, x):
        m = s.m; bs = m.band_split; outs, o = [], 0
        for w, net in zip(bs.dim_inputs, bs.to_features): outs.append(net(x[..., o:o + w]).unsqueeze(-2)); o += w
        x = torch.cat(outs, -2)
        for tt, ft in m.layers:
            x = rearrange(x, 'b t f d -> b f t d'); b, f, t, dd = x.shape
            x = tt(x.reshape(b * f, t, dd)).reshape(b, f, t, dd)
            x = rearrange(x, 'b f t d -> b t f d').reshape(b * t, f, dd)
            x = ft(x).reshape(b, t, f, dd)
        x = m.final_norm(x)
        return torch.cat([torch.cat([mlp(x[..., i, :]) for i, mlp in enumerate(me.to_freqs)], -1) for me in m.mask_estimators], -1)


def sw_features(core, raw):  # raw [B,2,n] -> (x [B,T,4100], st [B,2050,T,2]); as BSRoformer.forward
    m = core.m; b, s, n = raw.shape
    z = torch.stft(raw.reshape(b * s, n), **m.stft_kwargs, window=m.stft_window_fn().to(raw.device), return_complex=True)
    st = rearrange(torch.view_as_real(z).reshape(b, s, *z.shape[1:], 2), 'b s f t c -> b (f s) t c')
    return rearrange(st, 'b f t c -> b t (f c)'), st


def sw_apply_masks(core, st, masks):  # masks [B,T,6*4100] -> waveforms [B,6,2,n] in SW_STEMS order
    m = core.m; ns = m.num_stems
    mk = rearrange(masks.to(st.dtype), 'b t (n f c) -> b n f t c', n=ns, c=2)
    z = torch.view_as_complex(st.contiguous())[:, None] * torch.view_as_complex(mk.contiguous())
    z = rearrange(z, 'b n (f s) t -> (b n s) f t', s=2)
    wav = torch.istft(z, **m.stft_kwargs, window=m.stft_window_fn().to(st.device), return_complex=False)
    return rearrange(wav, '(b n s) t -> b n s t', n=ns, s=2)


def sw_ckpt(models_dir=None):  # shipped sw weights + config; main checkout's .cache first (worktrees), then this tree's
    common = subprocess.run(['git', '-C', str(HERE), 'rev-parse', '--git-common-dir'], capture_output=True, text=True).stdout.strip()
    roots = ([pathlib.Path(common).resolve().parent / '.cache'] if common else []) + [dt.ROOT / '.cache']
    if models_dir: roots = [pathlib.Path(models_dir)]
    for r in roots:
        for c, y in ((r / 'sw/sw.ckpt', r / 'models/sw-BS-Rofo-SW-Fixed.yaml'), (r / 'models/BS-Rofo-SW-Fixed.ckpt', r / 'models/sw-BS-Rofo-SW-Fixed.yaml'),
                     (r / 'sw.ckpt', r / 'sw-BS-Rofo-SW-Fixed.yaml'), (r / 'BS-Rofo-SW-Fixed.ckpt', r / 'sw-BS-Rofo-SW-Fixed.yaml')):  # last two: --models-dir pointing straight at a models dir
            if c.exists() and y.exists(): return c, y
    raise FileNotFoundError(f'sw checkpoint not found under {[str(r) for r in roots]}')


def load_core(model, dev, models_dir=None):  # -> dt.Core (duality, deux) or SwCore (sw); deux = stem 0 (vocals) of the stock 2-stem model, same transformer graph as Duality (12 time + 12 freq layers, dim 256 for deux)
    if model == 'duality': return dt.load(dev)
    if model == 'sw':  # loader pattern of spike/segmem/export_segmem.py load_shipped / scripts/export-roformer.py export()
        from audio_separator.separator.uvr_lib_v5.roformer import bs_roformer as bsr
        ck, y = sw_ckpt(models_dir); cfg = yaml.unsafe_load(open(y)); cfg['model']['flash_attn'] = False
        cfg['model']['attn_dropout'] = cfg['model']['ff_dropout'] = 0.0  # yaml says 0.1; training with it lost 1.1 dB against shipped in a 100-step A/B
        if not cfg['model'].get('linear_transformer_depth'): cfg['model'].pop('linear_transformer_depth', None)  # not an argument of audio-separator's model
        m = bsr.BSRoformer(**cfg['model']); sd = torch.load(ck, map_location='cpu', weights_only=True)  # third-party file: tensors only
        m.load_state_dict(sd.get('state_dict', sd), strict=True); return SwCore(m).to(dev)
    if model != 'deux': raise ValueError(f'unknown model {model!r}: duality, deux or sw')
    d = pathlib.Path(models_dir) if models_dir else deux_dir()
    cfg = yaml.unsafe_load(open(d / 'deux-config.yaml')); cfg['model']['flash_attn'] = False
    m = dt.mbr.MelBandRoformer(**cfg['model']); sd = torch.load(d / 'becruily_deux.ckpt', map_location='cpu', weights_only=False)  # trusted local file
    m.load_state_dict(sd.get('state_dict', sd), strict=True)
    return dt.Core(m).to(dev)
