"""Duality memory fine-tune gate verdict (stdlib only).
  python spike/segmem/gate_verdict.py --on3 on3s.json --on5 on5s.json --off3 off3s.json [--off5 off5s.json]
Reads paired results written by eval_segmem.py --app --ckpt NEW --compare BASE (field summary: delta_mean, boot_ci, n, wins, losses).
Rules (new minus base, bootstrap 95% CI): mem-on 3 s lower CI > 0, mem-on 5 s lower CI > 0, mem-off 3 s lower CI > -0.1 dB. off5 is shown, not gated.
Deux short-chunk gate (--deux, written by gate_deux.py): all four cells 3 s / 5 s x mem off / on must have paired 95% t CI lower bound > 0 (stats_deux.py CI; summary field t_ci); --off5 required.
sw gate (--sw, written by gate_sw.py): per cell file {songs, base, cand} arrays per target (instrumental, vocals, drums, bass); paired bootstrap 95% CI of the mean delta (10000 resamples, seed 0). PASS rules, fixed in advance (progress/All-Mixer/sw-short-ft-plan.md): instrumental on3 and on5 CI lower > 0; no cell with instrumental CI upper < 0; drums and bass mean delta >= -0.1 dB in every cell; vocals mean delta has the sign of the instrumental mean delta in every cell.
Prints a table and a last line `GATE: PASS` or `GATE: FAIL <failed rules>`; exit 0 PASS, 1 FAIL."""
import argparse, json, random, sys

RULES = (('on3', 'mem-on 3 s', 0.0), ('on5', 'mem-on 5 s', 0.0), ('off3', 'mem-off 3 s', -0.1))


DEUX = (('on3', 'mem-on 3 s', 0.0), ('on5', 'mem-on 5 s', 0.0), ('off3', 'mem-off 3 s', 0.0), ('off5', 'mem-off 5 s', 0.0))


def verdict(files, deux=False):  # files: {key: path}; returns (table lines, failed rule names)
    rows, bad = [f'{"run":12s} {"n":>3s} {"delta":>8s} {"CI low":>8s} {"CI high":>8s} {"W/L":>7s} {"need low >":>11s}  result'], []
    for key, label, thr in DEUX if deux else RULES + (('off5', 'mem-off 5 s', None),):
        if key not in files: continue
        s = json.load(open(files[key]))['summary']; lo, hi = s['t_ci' if deux else 'boot_ci']
        ok = None if thr is None else lo > thr
        if ok is False: bad.append(label)
        rows.append(f'{label:12s} {s["n"]:3d} {s["delta_mean"]:+8.3f} {lo:+8.3f} {hi:+8.3f} {s["wins"]:>3d}/{s["losses"]:<3d} {"info" if thr is None else format(thr, "+.1f"):>11s}  {"-" if ok is None else "PASS" if ok else "FAIL"}')
    return rows, bad


SW_CELLS = (('on3', 'mem-on 3 s'), ('on5', 'mem-on 5 s'), ('off3', 'mem-off 3 s'), ('off5', 'mem-off 5 s'))
BOOT, SEED, GUARD = 10000, 0, -0.1
TARGETS_SW = ('instrumental', 'vocals', 'drums', 'bass')


def paired(cell, t):  # paired delta (cand - base) of one target, songs with a finite value on both sides
    return [c - b for b, c in zip(cell['base'][t], cell['cand'][t]) if b is not None and c is not None]


def boot_ci(d, n=BOOT, seed=SEED):  # percentile bootstrap of the mean, fixed seed
    rng = random.Random(seed); k = len(d); m = sorted(sum(d[rng.randrange(k)] for _ in range(k)) / k for _ in range(n))
    return m[int(0.025 * n)], m[int(0.975 * n) - 1]


def verdict_sw(cells, n=BOOT):  # cells: {key: parsed cell dict}; returns (table lines, failed reasons)
    rows, bad = [f'{"cell":11s} {"n":>3s} {"inst":>7s} {"CI low":>8s} {"CI high":>8s} {"vocals":>7s} {"drums":>7s} {"bass":>7s}  checks'], []
    for key, label in SW_CELLS:
        c = cells[key]; di = paired(c, 'instrumental'); mi = sum(di) / len(di); lo, hi = boot_ci(di, n)
        mv, md, mb = (sum(x) / len(x) for x in (paired(c, 'vocals'), paired(c, 'drums'), paired(c, 'bass')))
        why = []
        if key in ('on3', 'on5') and not lo > 0: why.append(f'{label} instrumental CI low {lo:+.3f} <= 0')
        if hi < 0: why.append(f'{label} instrumental CI high {hi:+.3f} < 0')
        if md < GUARD: why.append(f'{label} drums {md:+.3f} < {GUARD}')
        if mb < GUARD: why.append(f'{label} bass {mb:+.3f} < {GUARD}')
        if not (mv * mi > 0 or (mv == 0 and mi == 0)): why.append(f'{label} vocals {mv:+.3f} vs instrumental {mi:+.3f} differ in sign')
        bad += why
        rows.append(f'{label:11s} {len(di):3d} {mi:+7.3f} {lo:+8.3f} {hi:+8.3f} {mv:+7.3f} {md:+7.3f} {mb:+7.3f}  ' + ('PASS' if not why else 'FAIL: ' + '; '.join(why)))
    return rows, bad


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--deux', action='store_true', help='deux rule: all four cells, t CI lower bound > 0'); ap.add_argument('--sw', action='store_true', help='sw rules (module doc), cell files from gate_sw.py')
    for k, label, _ in RULES: ap.add_argument(f'--{k}', help=f'{label} paired results JSON')
    ap.add_argument('--off5'); a = ap.parse_args(argv)
    if a.sw:
        assert all(getattr(a, k) for k, _ in SW_CELLS), '--sw needs --on3 --on5 --off3 --off5'
        rows, bad = verdict_sw({k: json.load(open(getattr(a, k))) for k, _ in SW_CELLS}); print('\n'.join(rows)); print('GATE: PASS' if not bad else 'GATE: FAIL ' + '; '.join(bad)); return 1 if bad else 0
    assert a.on3 and a.on5 and a.off3, '--on3 --on5 --off3 required'; assert not a.deux or a.off5, '--deux needs --off5'
    rows, bad = verdict({k: v for k, v in vars(a).items() if v and k not in ('deux', 'sw')}, a.deux)
    print('\n'.join(rows)); print('GATE: PASS' if not bad else 'GATE: FAIL ' + ', '.join(bad)); return 1 if bad else 0


if __name__ == '__main__': sys.exit(main())
