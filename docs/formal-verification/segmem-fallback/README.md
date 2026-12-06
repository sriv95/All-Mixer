# Segment-memory fallback model

Quint model `segmem-fallback.qnt` of the memory ladder: warm-up with segment memory on, then memory off, then "too slow"; mid-play switch-off after late steps; resets on seek, track change, delay and model change. Memory off = keep 0, empty cache, output as the shipped file.

Run: `docs/formal-verification/segmem-fallback/run.sh` (fast, `quint run`, about 10 s). `--full` = `quint verify` (needs a JVM), only with user approval before a merge or PR. Exit 0 all expectations met, 1 one differs, 2 setup or tool error, 3 timeout (`SEGMEM_TIMEOUT`, default 50 s). The repo skill is `SKILL.md` in this folder.

## Actions

Model is abstract: the gate result is a per-plan device fact (`memOnOk` implies `memOffOk`), late steps are a counter (switch off at 2, worklet bypass at 3).

| Quint action | What it models | code: |
|---|---|---|
| `init` | ladder at start, memory-on warm-up in flight | code: TODO(s2) |
| `buildPlan("trackChangeRebuild")` | track change that rebuilds the plan: cache cleared, ladder reruns | code: TODO(s2) |
| `buildPlan("delayChange")` | delay-plan change = new Run, also mid-warm-up (old warm-up becomes stale) | code: TODO(s2) |
| `buildPlan("modelChange")` | model change = new Run | code: TODO(s2) |
| `warmDone` | warm-up of the current plan returns: memory-on pass -> play with memory; fail -> memory-off warm-up; memory-off pass -> play without memory; fail -> too slow | code: TODO(s2) |
| `staleDone` | warm-up of a replaced plan returns, must be discarded | code: TODO(s2) |
| `playStep` | a normal step; with memory on it fills the cache | code: TODO(s2) |
| `lateStep` | slow step or splMiss; memory on and 2nd late step in the window: memory off for the rest of the plan; worklet bypass at the 3rd | code: TODO(s2) |
| `windowExpire` | the 10 s window passes, late counter back to 0 | code: TODO(s2) |
| `seek` | cache cleared, on/off state of the plan unchanged | code: TODO(s2) |
| `trackChangeKeep` | track change that does not rebuild the plan: cache cleared, state unchanged | code: TODO(s2) |

## Invariants

| Name | Promise |
|---|---|
| `noMemAfterOff` | after a switch-off the plan never has memory on and never plays with it |
| `noStaleCache` | a filled cache belongs to the current track/position and exists only with memory on |
| `tooSlowOnlyIfOffFails` | "too slow" only when the memory-off warm-up would fail too |
| `noStuck` | a warm-up phase always has its warm-up in flight; no stale warm-up result overwrote a plan |
| `noBypassWithMem` | memory-off fires before the worklet bypass |
| `memOffEmpty` | memory off means an empty cache |

Able to fail: the variants `nooffrung`, `applystale`, `norestart`, `nocacheclear`, `seekon`, `latethreshold` must each fail one invariant. Witness checks (`neverPlays`, `neverTooSlow`, `neverMemPlay`, `neverOffPlay`, `neverSwitchedOff`) must fail: the states are reachable, so the passes are not vacuous.

Not modelled: warm-up timing and sampling, the gate rule (MARGIN), real window timing (the 10 s window is the `windowExpire` action), cache contents.
