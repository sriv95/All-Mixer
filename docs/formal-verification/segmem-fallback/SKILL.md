---
name: segmem-fallback-formal-check
description: Rechecks the segment-memory fallback ladder model (memory-on warm-up, memory-off warm-up, too slow, mid-play switch-off, resets). Use after changing src/ml/segmem.ts, the ladder, warm-up or too-slow parts of src/ml/ml-worker.ts, src/ml/warmup.ts, or the worklet bypass in src/worklet/core.ts.
---

# Segment-memory fallback model

Property: (1) after a switch-off the plan never plays with memory; (2) a reset never leaves a stale cache feeding a new track or position; (3) "too slow" only when memory-off would fail too; (4) no stuck state between warm-up and play, and a stale warm-up never overwrites a new plan; (5) memory-off fires before the worklet bypass (Auto); (6) Always on never reaches memory off, Always off never runs a memory-on warm-up, a mode change starts a fresh run. Harm: wrong or glitchy audio from a stale cache, a device wrongly refused separation, or a stuck "warming" state.

Coverage: see the action table in README.md (the `code:` column lists file and function per action; `TODO(s2)` until filled).

Sync commit: not yet set (fill when the code lands; s2 fills the `code:` column).

Bounds and assumptions: `quint run`, 4000 samples (12000 for expected failures: the mode choice dilutes rare traces such as `seekon`), 14 steps. The gate result is a per-plan device fact, late steps a counter (switch off at 2, bypass at 3), the plan is rebuilt only by track change, delay change, model change or Session memory change (`mode` auto/on/off and `legacy` are plan facts). Passing is a simulation result, not a proof; `--full` (`quint verify`, JVM) is exhaustive within 14 steps.

Rerun: `docs/formal-verification/segmem-fallback/run.sh` (about 25 s; Quint 0.34.0 in `~/.cache/quint-npm`). Exit 0 all expectations met, 1 one differs, 2 setup or tool error, 3 timeout (`SEGMEM_TIMEOUT`, default 50 s, 900 s with `--full`; FAILED, not a pass). `--full` is 14 steps, 27 checks, about 3 min. It only with user approval before a merge or PR.

Real bug or modeling error: a failing `fixed` invariant prints the action trace. Replay it against the code (action names are code steps, see README.md). If the code does that, it is a real bug: report it, never weaken the invariant. If not, fix the model. A mutant that stops failing means the invariant or the variant switch was weakened.
