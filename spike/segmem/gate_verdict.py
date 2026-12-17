"""Duality memory fine-tune gate verdict (stdlib only).
  python spike/segmem/gate_verdict.py --on3 on3s.json --on5 on5s.json --off3 off3s.json [--off5 off5s.json]
Reads paired results written by eval_segmem.py --app --ckpt NEW --compare BASE (field summary: delta_mean, boot_ci, n, wins, losses).
Rules (new minus base, bootstrap 95% CI): mem-on 3 s lower CI > 0, mem-on 5 s lower CI > 0, mem-off 3 s lower CI > -0.1 dB. off5 is shown, not gated.
Deux short-chunk gate (--deux, written by gate_deux.py): all four cells 3 s / 5 s x mem off / on must have paired 95% t CI lower bound > 0 (stats_deux.py CI; summary field t_ci); --off5 required.
Prints a table and a last line `GATE: PASS` or `GATE: FAIL <failed rules>`; exit 0 PASS, 1 FAIL."""
import argparse, json, sys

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


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--deux', action='store_true', help='deux rule: all four cells, t CI lower bound > 0')
    for k, label, _ in RULES: ap.add_argument(f'--{k}', required=True, help=f'{label} paired results JSON')
    ap.add_argument('--off5'); a = ap.parse_args(argv); assert not a.deux or a.off5, '--deux needs --off5'
    rows, bad = verdict({k: v for k, v in vars(a).items() if v and k != 'deux'}, a.deux)
    print('\n'.join(rows)); print('GATE: PASS' if not bad else 'GATE: FAIL ' + ', '.join(bad)); return 1 if bad else 0


if __name__ == '__main__': sys.exit(main())
