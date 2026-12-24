"""Helpers of the unattended sw fine-tune job chain (spike/finetune/8*-sw-*.ps1). Stdlib only.
  python job_util.py rule <pick.json> <verdict.json>   checkpoint rule, exit 0 continue, 10 STOP
  python job_util.py select <run-dir> <out-dir> <n> <final-step>   link n snapshots spread evenly over the run, final one included
past_deadline(): env SW_DEADLINE (unix seconds) has passed; scripts then stop in a resumable state and exit DEADLINE_EXIT."""
import json, math, os, pathlib, re, shutil, sys, time

DEADLINE_EXIT, STOP_EXIT = 3, 10


def past_deadline():
    d = os.environ.get('SW_DEADLINE'); return bool(d) and time.time() >= float(d)


def write_json(path, obj):  # tmp + rename: a killed job never leaves a half-written JSON
    tmp = str(path) + '.tmp'
    with open(tmp, 'w') as f: json.dump(obj, f, indent=1)
    os.replace(tmp, path)


def ckpt_rule(res):  # pick_snapshot.py JSON with one snapshot -> verdict dict; STOP when the CI upper bound of the mean delta over the modes is below 0
    sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / 'segmem'))
    from gate_verdict import boot_ci
    assert len(res['snaps']) == 1, f'expected one snapshot, got {list(res["snaps"])}'
    (name, snap), = res['snaps'].items(); modes = sorted(res['base']); assert modes == ['off3', 'off5'], modes
    d = []
    for s in res['songs']:
        v = [(snap[m][s], res['base'][m][s]) for m in modes]  # KeyError = a song was not scored
        if all(a is not None and b is not None and math.isfinite(a) and math.isfinite(b) for a, b in v): d.append(sum(a - b for a, b in v) / len(v))
    assert d, 'no finite song'
    lo, hi = boot_ci(d)
    return dict(snapshot=name, n=len(d), songs=len(res['songs']), mean_delta=sum(d) / len(d), ci=[lo, hi], verdict='STOP' if hi < 0 else 'CONTINUE')


def select(steps, n, final):  # n of the snapshot steps (step 0 excluded) nearest to final*k/n, k = n..1; the final step is always one
    left = sorted(s for s in set(steps) if 0 < s <= final); assert final in left, f'no snapshot at final step {final}'
    out = []
    for k in range(min(n, len(left)), 0, -1):
        t = final * k / min(n, len(set(steps) - {0})); s = min(left, key=lambda x: (abs(x - t), -x)); out.append(s); left.remove(s)
    return sorted(out)


def main(a):
    if a[0] == 'rule':
        v = ckpt_rule(json.load(open(a[1]))); write_json(a[2], v); print(json.dumps(v)); return STOP_EXIT if v['verdict'] == 'STOP' else 0
    assert a[0] == 'select', a
    run, out, n, final = pathlib.Path(a[1]), pathlib.Path(a[2]), int(a[3]), int(a[4])
    got = select([int(re.sub(r'\D', '', p.stem)) for p in run.glob('snap_*.pt')], n, final); out.mkdir(parents=True, exist_ok=True)
    stray = [p.name for p in out.glob('snap_*.pt') if int(re.sub(r'\D', '', p.stem)) not in got]; assert not stray, f'{out} holds other snapshots: {stray}'
    for s in got:
        src, dst = run / f'snap_{s}.pt', out / f'snap_{s}.pt'
        if dst.exists(): continue
        try: os.link(src, dst)
        except OSError: shutil.copy2(src, dst)
    print('selected', ' '.join(map(str, got))); return 0


if __name__ == '__main__': sys.exit(main(sys.argv[1:]))
