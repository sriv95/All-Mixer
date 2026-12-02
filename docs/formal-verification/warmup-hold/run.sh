#!/usr/bin/env bash
# Fast check of the warm-up hold model (warmup-hold.qnt). No flag = `quint run` simulation, a few seconds.
# `--full` = exhaustive `quint verify` (Apalache, needs a JVM): run it only after the user approved it,
# before a merge to main or a PR.
# Exit codes: 0 all checks behave as expected, 1 a check differs from its expectation, 2 setup error,
#             3 timed out (FAILED, not a pass; limit WARMUP_HOLD_TIMEOUT seconds, default 50).
# Each check is `module:invariant:expect`. `fail` = the model must produce a counterexample (the able-to-fail
# variants and the documented backstop exception).
set -u
QUINT_VERSION=0.34.0
DIR="$(cd "$(dirname "$0")" && pwd)"
PREFIX="${QUINT_PREFIX:-$HOME/.cache/quint-npm}"
QUINT="$PREFIX/node_modules/.bin/quint"
if [ ! -x "$QUINT" ]; then
  npm i --prefix "$PREFIX" "@informalsystems/quint@$QUINT_VERSION" >/dev/null 2>&1 || { echo "setup: cannot install quint $QUINT_VERSION"; exit 2; }
fi
MODE=run
[ "${1:-}" = "--full" ] && MODE=verify
exec python3 -I - "$QUINT" "$DIR/warmup-hold.qnt" "$MODE" "${WARMUP_HOLD_TIMEOUT:-50}" <<'PY'
import os, signal, subprocess, sys, time
quint, spec, mode, limit = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
CHECKS = [
    ("fixed", "spinnerIffHeld", "pass", "invariant 2: spinner shown iff hold active"),
    ("fixed", "heldIsPaused", "pass", "a held video is paused"),
    ("fixed", "noPlayWhileWarming", "pass", "invariant 1 while warming"),
    ("fixed", "noPlayWhileArmed", "pass", "invariant 1 while armed (waiting for the engine answer)"),
    ("prefix", "noPlayBeforeSeparatedExceptBackstop", "fail", "pre-fix order (release on 'on') breaks invariant 1"),
    ("fixed", "heldIsPausedStrict", "pass", "a held video is paused at every instant (player play() refused while held)"),
    ("fixed", "noPlayBeforeSeparatedExceptBackstop", "pass", "invariant 1 in full: 'on' while paused or between play and 'playing' is armed too"),
    ("norefuse", "heldIsPausedStrict", "fail", "pre-round-2: the player's own play() resumes the held element"),
    ("fixed", "noSilentPicture", "pass", "restart: no picture advances before separated sound at the new delay"),
    ("fixed", "resumeAtHeard", "pass", "restart: video seeks to T - D_old, never ahead of what was heard"),
    ("fixed", "pictureNotAheadOfVideo", "pass", "restart: overlay never shows a frame beyond the video position"),
    ("nofreeze", "noSilentPicture", "fail", "bug: overlay plays out its old queue during the hold"),
    ("seekdelta", "resumeAtHeard", "fail", "bug: seek by the added delay instead of T - D_old"),
    ("fixed", "overlayKeptWhileHeld", "pass", "push() keeps the old overlay delay while held or warming"),
    ("fixed", "delayAtRelease", "pass", "at every frozen hold end (ml answer, backstop) the overlay delay equals the chain latency"),
    ("syncwarm", "overlayKeptWhileHeld", "fail", "old push(): syncDelay during warming moves the overlay delay to the bypass latency"),
    ("noapply", "delayAtRelease", "fail", "bug: release on the ml answer without applying the ml delay"),
    ("nobackstopsync", "delayAtRelease", "fail", "bug: ARM_WAIT_MS backstop releases without applying the chain's delay"),
    ("fixed", "noPlayBeforeSeparated", "fail", "DOCUMENTED EXCEPTION: ARM_WAIT_MS backstop releases before the answer (legitimate only when the engine never answers)"),
]
# restart checks need deep traces (restart after queue fill): more samples; the older checks stay at 3000 to keep the run under the time limit
RESTART = ("noSilentPicture", "resumeAtHeard", "pictureNotAheadOfVideo")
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
        cmd = [quint, "run", spec, f"--main={mod}", f"--invariant={inv}", f"--max-samples={30000 if mod == 'nofreeze' else 10000 if inv in RESTART or mod in ('seekdelta', 'syncwarm', 'noapply', 'nobackstopsync') else 3000}", "--max-steps=12", "--seed=7"]
    else:
        cmd = [quint, "verify", spec, f"--main={mod}", f"--invariant={inv}", "--max-steps=12"]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, start_new_session=True)
    procs.append(p)
    try:
        out, _ = p.communicate(timeout=max(1, limit - (time.time() - start)))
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
