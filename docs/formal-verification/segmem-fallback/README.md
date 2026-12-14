# Segment-memory fallback model

Quint model `segmem-fallback.qnt` of the memory ladder: warm-up with segment memory on, then memory off, then "too slow"; mid-play switch-off after late steps; resets on seek, track change, delay, model and Session memory mode change. Memory off = keep 0, empty cache, output as the shipped file.

Session memory (`mode`, src/shared/segmem-mode.ts) has three values. Auto: the ladder above. Always on: no memory-off rung, at the start or after late steps; a refused memory-on warm-up is "too slow" (late steps then meet the worklet bypass with memory on). Always off: no memory-on warm-up, memory never on. A file without memory inputs (`legacy`) has only the memory-off rung in every mode. A mode change starts a fresh run.

Run: `docs/formal-verification/segmem-fallback/run.sh` (fast, `quint run`, about 25 s). `--full` = `quint verify` (needs a JVM), only with user approval before a merge or PR. Exit 0 all expectations met, 1 one differs, 2 setup or tool error, 3 timeout (`SEGMEM_TIMEOUT`, default 50 s). The repo skill is `SKILL.md` in this folder.

## Actions

Model is abstract: the gate result is a per-plan device fact (`memOnOk` implies `memOffOk`), late steps are a counter (switch off at 2, worklet bypass at 3). `mode` and `legacy` are chosen at `init` and at each rebuilt plan.

| Quint action | What it models | code: |
|---|---|---|
| `init` | ladder at start, memory-on warm-up in flight | code: src/ml/ml-worker.ts:324 (SegmemState creation; memory off from the start in Always off), src/ml/ml-worker.ts:403 (ladder) |
| `buildPlan("trackChangeRebuild")` | track change that rebuilds the plan: cache cleared, ladder reruns | code: src/ml/ml-worker.ts:222-223 (a rebuilt plan = new startRoformer Run, ladder reruns), src/ml/ml-worker.ts:403 |
| `buildPlan("delayChange")` | delay-plan change = new Run, also mid-warm-up (old warm-up becomes stale) | code: src/ml/ml-worker.ts:223 (myGen), src/ml/ml-worker.ts:404-420 (new Run: fresh ladder; the old Run's result dropped) |
| `buildPlan("modelChange")` | model change = new Run | code: src/ml/ml-worker.ts:223, src/ml/ml-worker.ts:403 |
| `modeChange` | Session memory changed: a fresh run with the new mode (no change for mdx, which ignores it; not modelled) | code: src/content/audio/ml-host.ts:54 (mode in ML_INIT), src/ml/ml-worker.ts:226 (effectiveSegmemMode per Run) |
| `warmDone` | warm-up of the current plan returns: memory-on pass -> play with memory; fail -> memory-off warm-up; memory-off pass -> play without memory; fail -> too slow. Always on: a failed memory-on warm-up is too slow, no memory-off rung. Always off and a legacy file start at the memory-off warm-up | code: src/ml/segmem-ladder.ts:20-30 (runLadder: `mode !== 'off'` gate, `mode === 'on'` returns slow), src/ml/ml-worker.ts:404-420, src/ml/ml-worker.ts:459 (Always on too slow text, alwaysOnCause) |
| `staleDone` | warm-up of a replaced plan returns, must be discarded | code: src/ml/segmem-ladder.ts:23,28 (current() false = stale), src/ml/ml-worker.ts:417,458 (no result posted) |
| `playStep` | a normal step; with memory on it fills the cache | code: src/ml/segmem.ts:100 (SegmemState.step fills the cache with memory on) |
| `lateStep` | slow step or splMiss; Auto, memory on and 2nd late step in the window: memory off for the rest of the plan; worklet bypass at the 3rd. Always on never switches off (bypass with memory on); Always off has no memory to switch | code: src/ml/ml-worker.ts:494-504 (existing slow-step signal), src/ml/segmem-ladder.ts:57-72 (LateGate, `mode !== 'auto'` returns false) | |
| `windowExpire` | the 10 s window passes, late counter back to 0 | code: src/ml/segmem-ladder.ts:67 (times older than 10 s dropped) |
| `seek` | cache cleared, on/off state of the plan unchanged | code: src/ml/ml-worker.ts:617 (engine.reset -> SegmemState.reset, memory flag kept) |
| `trackChangeKeep` | track change that does not rebuild the plan: cache cleared, state unchanged | code: src/ml/ml-worker.ts:615-617 (new epoch -> engine.reset, same) |

## Invariants

| Name | Promise |
|---|---|
| `noMemAfterOff` | after a switch-off the plan never has memory on and never plays with it |
| `noStaleCache` | a filled cache belongs to the current track/position and exists only with memory on |
| `tooSlowOnlyIfOffFails` | "too slow" only when the memory-off warm-up would fail too, or in Always on on a memory file when memory-on failed (changed on purpose: Always on never falls back) |
| `noStuck` | a warm-up phase always has its warm-up in flight; no stale warm-up result overwrote a plan |
| `noBypassWithMem` | memory-off fires before the worklet bypass (Always on excepted: it has no switch-off, by design) |
| `memOffEmpty` | memory off means an empty cache |
| `onNeverOff` | Always on on a memory file: no memory-off warm-up, no play without memory, no switch-off, also after a mode change |
| `offNeverMem` | Always off or a file without memory: no memory-on warm-up ran, memory never on |

Able to fail: the variants `nooffrung`, `applystale`, `norestart`, `nocacheclear`, `seekon`, `latethreshold`, `onfallback` (Always on falls back to off), `onlateoff` (late steps switch off in Always on), `offmemwarm` (Always off warms up with memory), `modekeep` (a mode change keeps the old plan) must each fail one invariant. Witness checks (`neverPlays`, `neverTooSlow`, `neverMemPlay`, `neverOffPlay`, `neverSwitchedOff`, `neverOnTooSlow`, `neverOnMemPlay`, `neverOffModePlay`, `neverLegacyOnPlay`) must fail: the states are reachable, so the passes are not vacuous.

Not modelled: the remembered-speed cache (`rememberedStart`, `|mem` and `|nomem` keys; covered by tests in src/ml/segmem-fallback.test.ts), the stem cache for Preload and Export, the plan search as its own step (it is part of the abstract gate fact `memOnOk`; the model did not catch the base-step refusal in `planRof`, covered by the `planWithLadder` tests in src/ml/segmem-fallback.test.ts), warm-up timing and sampling, the gate rule (MARGIN; Always on, live, with a memory file uses RELAXED_MARGIN 1.1 via `relaxedMargin`, src/ml/segmem-ladder.ts:93, `planRof` `relaxed` and `gateMs`, src/ml/rof-plan.ts: it only moves the per-plan gate fact and the late-step threshold, not the ladder), real window timing (the 10 s window is the `windowExpire` action), cache contents.
