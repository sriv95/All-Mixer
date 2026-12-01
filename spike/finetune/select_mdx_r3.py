"""r3 snapshot selection: score every snap_*.pt of a run dir on the holdout songs at 64 and 256 frames, pick the best 64-frame mean SDR among snapshots whose 256-frame mean >= r2's 256-frame mean (same songs) - 0.1.
  python spike/finetune/select_mdx_r3.py RUN_DIR --holdout spike/finetune/holdout_r3.txt [--r2 r2.pt] [--device cuda] [--musdb DIR] [--glob 'snap_*.pt'] [--out select_r3.json]
Writes RUN_DIR/best_by_sdr.txt (file name of the pick, as r2) and --out JSON (default RUN_DIR/select_r3.json). Exit 1 and no txt when no snapshot qualifies.
holdout_r3.txt: one song name per line (eval_set_49.json names; blank and # lines ignored).
Chunking check (stage s1b): mdx_torch.separate (mdx_torch.py:56-76) == app MdxStream (src/ml/mdx.ts) at fixed T: segment N=(T-1)*1024+4096 (mdx.ts:56, mdx-plan.ts:30), block/hop H=N/2 (50 %, mdx.ts:57),
  one H of leading zeros (seg.fill(0) in reset, mdx.ts:84) and trailing zeros to ceil((n+H)/H) blocks, periodic Hann analysis window (mdx.ts:77), iSTFT / sum(w^2) where > 1e-10 else 1 (mdx.ts:79-82 vs mdx_torch.py:62-63),
  periodic Hann cross-fade over N (mdx.ts:83 vs :63), output delayed by H and trimmed to [H, H+n) (stream_eval_mdx / eval_mdx_r2.mjs R = H), 4 bins layout [Lre, Lim, Rre, Rim] bins 0..2047, bin 2048 = 0, no centre pad,
  COMP 1. Only difference: float64 torch FFT vs the app's float32 buffers / fp16 model: numeric, not structural. So no extra fixed-T mode is needed; the gate and this script call separate() directly."""
import argparse, json, pathlib, statistics as st, sys
HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import gate_mdx_r3 as g

MARGIN = 0.1


def pick(rows, r2_long, margin=MARGIN):  # rows: [{name, short, long}] -> best by short among long >= r2_long - margin, or None
    ok = [r for r in rows if r['long'] >= r2_long - margin]
    return max(ok, key=lambda r: r['short']) if ok else None


if __name__ == '__main__':
    ap = argparse.ArgumentParser(); ap.add_argument('run_dir'); ap.add_argument('--holdout', required=True); ap.add_argument('--r2', default=str(g.R2_DEFAULT)); ap.add_argument('--device', default='cuda')
    ap.add_argument('--songs', help='items {dir,name,start,dur}; default: holdout names as MUSDB train songs, 10 s from 30 s in (as train_mdx.py load_eval)'); ap.add_argument('--musdb'); ap.add_argument('--glob', default='snap_*.pt'); ap.add_argument('--out')
    a = ap.parse_args(); run = pathlib.Path(a.run_dir); dev = a.device
    names = {l.strip() for l in open(a.holdout) if l.strip() and not l.startswith('#')}
    if not a.songs: a.songs = str(run / 'holdout_items.json'); json.dump([dict(name=n, dir=str(pathlib.Path(a.musdb or '.') / n), start=30, dur=10) for n in sorted(names)], open(a.songs, 'w'))
    songs = g.load_songs(a.songs, a.musdb, names=names); miss = names - {s[0] for s in songs}
    print(f'holdout {len(names)} names, {len(songs)} scored, not scored (missing or silent): {sorted(miss)}', flush=True)
    snaps = sorted(run.glob(a.glob), key=lambda p: int(''.join(c for c in p.stem if c.isdigit()) or 0)); assert snaps, f'no {a.glob} in {run}'
    m = g.load_model(a.r2, dev); r2 = {T: g.score(m, songs, T, dev, 'r2') for T in g.FRAMES}; del m
    r2_mean = {T: st.mean(r2[T].values()) for T in g.FRAMES}; rows = []
    for p in snaps:
        m = g.load_model(str(p), dev); s = {T: g.score(m, songs, T, dev, p.stem) for T in g.FRAMES}; del m
        rows.append(dict(name=p.name, short=st.mean(s[64].values()), long=st.mean(s[256].values()), per_song=s)); print(f"{p.name} short64 {rows[-1]['short']:.3f} long256 {rows[-1]['long']:.3f} (r2 {r2_mean[64]:.3f} / {r2_mean[256]:.3f})", flush=True)
    best = pick(rows, r2_mean[256])
    res = dict(argv=sys.argv, n=len(songs), r2=dict(mean=r2_mean, per_song=r2), margin=MARGIN, rows=rows, best=best['name'] if best else None)
    json.dump(res, open(a.out or run / 'select_r3.json', 'w'), indent=1)
    if not best: print('NO snapshot with long256 >= r2 - 0.1'); sys.exit(1)
    (run / 'best_by_sdr.txt').write_text(best['name']); print('best', best['name'], f"short64 {best['short']:.3f} long256 {best['long']:.3f}")
