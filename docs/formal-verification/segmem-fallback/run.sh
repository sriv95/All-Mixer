#!/usr/bin/env bash
# Fast check of the segment-memory fallback model (segmem-fallback.qnt). No flag = `quint run` simulation, a few seconds.
# `--full` = exhaustive `quint verify` (Apalache, needs a JVM): run it only after the user approved it,
# before a merge to main or a PR.
# Exit codes: 0 all checks behave as expected, 1 a check differs from its expectation, 2 setup error,
#             3 timed out (FAILED, not a pass; limit SEGMEM_TIMEOUT seconds, default 50 fast, 900 with --full).
# Each check is `module:invariant:expect`. `fail` = the model must produce a counterexample (the able-to-fail
# variants).
set -u
QUINT_VERSION=0.34.0
DIR="$(cd "$(dirname "$0")" && pwd)"
PREFIX="${QUINT_PREFIX:-$HOME/.cache/quint-npm}"
QUINT="$PREFIX/node_modules/.bin/quint"
if [ ! -x "$QUINT" ]; then
  npm i --prefix "$PREFIX" "@informalsystems/quint@$QUINT_VERSION" >/dev/null 2>&1 || { echo "setup: cannot install quint $QUINT_VERSION"; exit 2; }
fi
MODE=run
DEFAULT_TIMEOUT=50
if [ "${1:-}" = "--full" ]; then MODE=verify; DEFAULT_TIMEOUT=900; fi
exec python3 -I - "$QUINT" "$DIR/segmem-fallback.qnt" "$MODE" "${SEGMEM_TIMEOUT:-$DEFAULT_TIMEOUT}" <<'PY'
import os, signal, subprocess, sys, time
quint, spec, mode, limit = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
CHECKS = [
    ("fixed", "noMemAfterOff", "pass", "invariant 1: after a switch-off the plan never has memory on or plays with it"),
    ("fixed", "noStaleCache", "pass", "invariant 2: a filled cache belongs to the current track/position and needs memory on"),
    ("fixed", "tooSlowOnlyIfOffFails", "pass", "invariant 3: too slow only when memory-off would fail too"),
    ("fixed", "noStuck", "pass", "invariant 4: a warm-up phase always has its warm-up in flight, no stale result applied"),
    ("fixed", "noBypassWithMem", "pass", "invariant 5: memory-off fires before the worklet bypass"),
    ("fixed", "memOffEmpty", "pass", "memory off means an empty cache"),
    ("nooffrung", "tooSlowOnlyIfOffFails", "fail", "bug: failed memory-on warm-up goes straight to too slow"),
    ("applystale", "noStuck", "fail", "bug: stale warm-up result applied after a delay change"),
    ("norestart", "noStuck", "fail", "bug: plan rebuilt but no new warm-up started"),
    ("nocacheclear", "noStaleCache", "fail", "bug: seek/track change leave the cache filled"),
    ("seekon", "noMemAfterOff", "fail", "bug: seek turns memory back on"),
    ("latethreshold", "noBypassWithMem", "fail", "bug: switch-off threshold above the worklet bypass"),
    ("fixed", "onNeverOff", "pass", "invariant 7: Always on never reaches memory off (start, late steps) on a memory file"),
    ("fixed", "offNeverMem", "pass", "invariant 8: Always off or a file without memory never runs a memory-on warm-up"),
    ("onfallback", "onNeverOff", "fail", "bug: Always on falls back to memory off"),
    ("onlateoff", "onNeverOff", "fail", "bug: late steps switch memory off in Always on"),
    ("offmemwarm", "offNeverMem", "fail", "bug: Always off runs a memory-on warm-up"),
    ("modekeep", "onNeverOff", "fail", "bug: a mode change keeps the running plan"),
    ("fixed", "neverOnTooSlow", "fail", "witness: Always on too slow while memory off would pass is reachable"),
    ("fixed", "neverOnMemPlay", "fail", "witness: Always on plays with memory"),
    ("fixed", "neverOffModePlay", "fail", "witness: Always off plays"),
    ("fixed", "neverLegacyOnPlay", "fail", "witness: Always on plays a file without memory"),
    ("fixed", "neverPlays", "fail", "witness: play is reachable"),
    ("fixed", "neverTooSlow", "fail", "witness: too slow is reachable"),
    ("fixed", "neverMemPlay", "fail", "witness: play with memory is reachable"),
    ("fixed", "neverOffPlay", "fail", "witness: play with memory off from the ladder is reachable"),
    ("fixed", "neverSwitchedOff", "fail", "witness: mid-play switch-off is reachable"),
]
start = time.time()
procs = []
def kill(*_):
    for p in procs:
        try: os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError: pass
def die(*_):
    kill(); print("FAILED (not a pass): interrupted"); sys.exit(3)
signal.signal(signal.SIGINT, die); signal.signal(signal.SIGTERM, die)
bad = 0
for mod, inv, expect, why in CHECKS:
    if mode == "run":
        cmd = [quint, "run", spec, f"--main={mod}", f"--invariant={inv}", "--max-samples=%d" % (4000 if expect == "pass" else 12000), "--max-steps=14", "--seed=7"]
    else:
        cmd = [quint, "verify", spec, f"--main={mod}", f"--invariant={inv}", "--max-steps=14"]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
    procs.append(p)
    try:
        out, _ = p.communicate(timeout=max(0.1, limit - (time.time() - start)))
    except subprocess.TimeoutExpired:
        kill(); print(f"FAILED (not a pass): timeout after {limit:.0f}s in {mod}:{inv}"); sys.exit(3)
    violated = "Invariant violated" in out or "found a counterexample" in out
    ok = p.returncode == 0 and not violated
    got = "pass" if ok else ("fail" if violated else "error")
    if got == "error":
        print(out); print(f"FAILED: {mod}:{inv} tool error"); sys.exit(2)
    status = "OK " if got == expect else "BAD"
    if got != expect: bad += 1
    steps = out.count("[State ") - 1 if violated else 0
    last = ""
    if violated:
        acts = [l.split('"')[1] for l in out.splitlines() if "::last:" in l]
        last = " trace: " + " > ".join(acts)
    print(f"{status} {mod}:{inv} expect={expect} got={got}  ({why}){last}")
print(f"{'RESULT: OK' if bad == 0 else 'RESULT: FAIL'} ({mode}, {time.time() - start:.1f}s)")
sys.exit(1 if bad else 0)
PY
