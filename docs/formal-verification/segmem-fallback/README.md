# Segment-memory fallback model

Quint model `segmem-fallback.qnt` of the memory ladder: warm-up with segment memory on, then memory off, then "too slow"; mid-play switch-off after late steps; resets on seek, track change, delay and model change. Memory off = keep 0, empty cache, output as the shipped file.

Run: `docs/formal-verification/segmem-fallback/run.sh` (fast, `quint run`, about 10 s). `--full` = `quint verify` (needs a JVM), only with user approval before a merge or PR. Exit 0 all expectations met, 1 one differs, 2 setup or tool error, 3 timeout (`SEGMEM_TIMEOUT`, default 50 s). The repo skill is `SKILL.md` in this folder.

## Actions

Model is abstract: the gate result is a per-plan device fact (`memOnOk` implies `memOffOk`), late steps are a counter (switch off at 2, worklet bypass at 3).

| Quint action | What it models | code: |
|---|---|---|
| `init` | ladder at start, memory-on warm-up in flight | code: src/ml/ml-worker.ts:320 (memory on at SegmemState creation), src/ml/ml-worker.ts:384 (ladder) |
| `buildPlan("trackChangeRebuild")` | track change that rebuilds the plan: cache cleared, ladder reruns | code: src/ml/ml-worker.ts:220-222 (a rebuilt plan = new startRoformer Run, ladder reruns), src/ml/ml-worker.ts:384 |
| `buildPlan("delayChange")` | delay-plan change = new Run, also mid-warm-up (old warm-up becomes stale) | code: src/ml/ml-worker.ts:222 (myGen), src/ml/ml-worker.ts:384-405 (new Run: fresh ladder from memory on; the old Run's result dropped) |
| `buildPlan("modelChange")` | model change = new Run | code: src/ml/ml-worker.ts:222, src/ml/ml-worker.ts:384 |
| `warmDone` | warm-up of the current plan returns: memory-on pass -> play with memory; fail -> memory-off warm-up; memory-off pass -> play without memory; fail -> too slow | code: src/ml/segmem-ladder.ts:16-24 (runLadder), src/ml/ml-worker.ts:384-395 |
| `staleDone` | warm-up of a replaced plan returns, must be discarded | code: src/ml/segmem-ladder.ts:19,22 (current() false = stale), src/ml/ml-worker.ts:437 (no result posted) |
| `playStep` | a normal step; with memory on it fills the cache | code: src/ml/segmem.ts:64 (SegmemState.step fills the cache with memory on) |
| `lateStep` | slow step or splMiss; memory on and 2nd late step in the window: memory off for the rest of the plan; worklet bypass at the 3rd | code: src/ml/ml-worker.ts:475-479 (existing slow-step signal), src/ml/segmem-ladder.ts:35-41 (LateGate) |
| `windowExpire` | the 10 s window passes, late counter back to 0 | code: src/ml/segmem-ladder.ts:36 (times older than 10 s dropped) |
| `seek` | cache cleared, on/off state of the plan unchanged | code: src/ml/ml-worker.ts:595 (engine.reset -> SegmemState.reset, memory flag kept) |
| `trackChangeKeep` | track change that does not rebuild the plan: cache cleared, state unchanged | code: src/ml/ml-worker.ts:595 (new epoch -> engine.reset, same) |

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

Not modelled: the plan search as its own step (it is part of the abstract gate fact `memOnOk`; the model did not catch the base-step refusal in `planRof`, covered by the `planWithLadder` tests in src/ml/segmem-fallback.test.ts), warm-up timing and sampling, the gate rule (MARGIN), real window timing (the 10 s window is the `windowExpire` action), cache contents.
