"""Shared by train_duality.py and pick_snapshot.py: deux core loader and the MUSDB validation holdout."""
import pathlib, subprocess, sys
import torch, yaml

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


def load_core(model, dev, models_dir=None):  # -> dt.Core; deux = stem 0 (vocals) of the stock 2-stem model, same transformer graph as Duality (12 time + 12 freq layers, dim 256 for deux)
    if model == 'duality': return dt.load(dev)
    d = pathlib.Path(models_dir) if models_dir else deux_dir()
    cfg = yaml.unsafe_load(open(d / 'deux-config.yaml')); cfg['model']['flash_attn'] = False
    m = dt.mbr.MelBandRoformer(**cfg['model']); sd = torch.load(d / 'becruily_deux.ckpt', map_location='cpu', weights_only=False)  # trusted local file
    m.load_state_dict(sd.get('state_dict', sd), strict=True)
    return dt.Core(m).to(dev)
