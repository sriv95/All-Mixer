"""python spike/duality_ft/test_job_util.py : checkpoint STOP/continue rule, snapshot selection, deadline."""
import os, pathlib, sys, time
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import job_util as ju


def res(deltas):
    songs = [f's{i}' for i in range(len(deltas))]; base = {m: {s: 10.0 for s in songs} for m in ('off3', 'off5')}
    return dict(songs=songs, base=base, snaps={'snap_9.pt': {m: {s: 10.0 + d for s, d in zip(songs, deltas)} for m in base}})


assert ju.ckpt_rule(res([-.5, -.6, -.4, -.5]))['verdict'] == 'STOP'
assert ju.ckpt_rule(res([.5, .6, .4, .5]))['verdict'] == 'CONTINUE'
assert ju.ckpt_rule(res([-.5, .4, -.3, .3]))['verdict'] == 'CONTINUE'  # mean below 0, CI upper above 0
r = res([-.5, -.5]); del r['snaps']['snap_9.pt']['off5']['s1']
try: ju.ckpt_rule(r); raise AssertionError('unscored song accepted')
except KeyError: pass
steps = [0] + list(range(160, 5400, 160)) + [5400]
got = ju.select(steps, 10, 5400); assert len(got) == 10 and got[-1] == 5400 and 0 not in got and all(abs(g - 540 * (i + 1)) <= 80 for i, g in enumerate(got)), got
assert ju.select([0, 5, 12], 10, 12) == [5, 12]
os.environ.pop('SW_DEADLINE', None); assert not ju.past_deadline()
os.environ['SW_DEADLINE'] = str(time.time() - 1); assert ju.past_deadline()
os.environ['SW_DEADLINE'] = str(time.time() + 60); assert not ju.past_deadline()
print('test_job_util ok')
