---
name: segmem-fallback-formal-check
description: Rechecks the segment-memory fallback ladder model (memory-on warm-up, memory-off warm-up, too slow, mid-play switch-off, resets). Use after changing src/ml/segmem.ts, the ladder, warm-up or too-slow parts of src/ml/ml-worker.ts, src/ml/warmup.ts, or the worklet bypass in src/worklet/core.ts.
---

# Segment-memory fallback model

Property: (1) after a switch-off the plan never plays with memory; (2) a reset never leaves a stale cache feeding a new track or position; (3) "too slow" only when memory-off would fail too; (4) no stuck state between warm-up and play, and a stale warm-up never overwrites a new plan; (5) memory-off fires before the worklet bypass. Harm: wrong or glitchy audio from a stale cache, a device wrongly refused separation, or a stuck "warming" state.

Coverage: see the action table in README.md (the `code:` column lists file and function per action; `TODO(s2)` until filled).

Sync commit: not yet set (fill when the code lands; s2 fills the `code:` column).

Bounds and assumptions: `quint run`, 4000 samples (3000 for expected failures), 14 steps. The gate result is a per-plan device fact, late steps a counter (switch off at 2, bypass at 3), the plan is rebuilt only by track change, delay change or model change. Passing is a simulation result, not a proof; `--full` (`quint verify`, JVM) is exhaustive within 14 steps.

Rerun: `docs/formal-verification/segmem-fallback/run.sh` (about 10 s; Quint 0.34.0 in `~/.cache/quint-npm`). Exit 0 all expectations met, 1 one differs, 2 setup or tool error, 3 timeout (`SEGMEM_TIMEOUT`, default 50 s; FAILED, not a pass). `--full` only with user approval before a merge or PR.

Real bug or modeling error: a failing `fixed` invariant prints the action trace. Replay it against the code (action names are code steps, see README.md). If the code does that, it is a real bug: report it, never weaken the invariant. If not, fix the model. A mutant that stops failing means the invariant or the variant switch was weakened.
