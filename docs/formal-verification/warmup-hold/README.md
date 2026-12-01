---
name: warmup-hold-formal-check
description: Rechecks the warm-up hold ordering model (hold the video until the engine answers 'ml'). Use after changing src/content/warmup-hold.ts, or the selector.onChange, endHold, 'playing' listener or chain.onLatencyChange parts of src/content/content.ts.
---

# Warm-up hold model

Property: (1) the video never plays un-held while separated audio is not yet available; (2) the spinner is shown iff the hold is active. Harm: the original mix plays behind the spinner, or the live picture plays against the silent gap of the first separated chunk.

Coverage: `WarmupHold.hold/release/onPauseRequest` (warmup-hold.ts), `selector.onChange`, `endHold`, `holdWanted`, the `playing` listener, `ARM_WAIT_MS` timer and `chain.onLatencyChange` (content.ts ~57-103, 156-158), and the page-world `play()` wrapper that refuses the player's `play()` while the element carries `HOLD_ATTR` (src/page/bridge.ts, `HTMLMediaElement.prototype.play`). Delay-change restart (Separate mode, `restart`/`tick`/`ovStep`/`rsDone` actions): engine-select restart on a delay change while playing (engine -> bypass, `warming`, hold), `DelayedVideo` seek to T - D_old with the overlay frozen and its old queue dropped, release only on the separated answer, then resume. Positions are abstract frame counts (`vpos` video, `shown` overlay/heard, `qlen` queued frames, `D` delay 1..3, grow or shrink). Invariants: `noSilentPicture`, `resumeAtHeard`, `pictureNotAheadOfVideo`; bugged variants `nofreeze` (overlay plays out its old queue) and `seekdelta` (seek by the added delay) must fail. Not modelled: the 1 s `swallow` flag, `play()` refused by autoplay rules, frame timing inside `DelayedVideo`, first-chunk fill (`watchDelayGap`). Seek, ad start/end and the player's own `play()` call are the `play` action: it can fire at any time. Held, the wrapper refuses it; not held, the element starts and `playing` is queued.

Rerun: `docs/formal-verification/warmup-hold/run.sh` (fast, `quint run` 3000 samples (10000 for the restart checks), 12 steps, about 30 s; Quint 0.34.0 installed to `~/.cache/quint-npm`). `--full` = `quint verify`, only with user approval before a merge or PR. Exit 0 all expectations met, 1 an expectation differs, 2 setup or tool error, 3 timeout (`WARMUP_HOLD_TIMEOUT`, default 50 s).

Checks: invariants that must pass on the fixed order; the pre-fix variant (`ARM_FIRST=false`, release on `on`) must fail; `norefuse` (no `play()` wrapper) must fail `heldIsPausedStrict`; one documented exception must fail (below).

Documented exception (not weakened): backstop, `warming > on > backstop`. `ARM_WAIT_MS` fires before the engine answer and the video plays on the original mix. Legitimate only when the audio context never answers; a late answer only sets the picture delay afterwards.

Closed gaps, now normal passing checks: `on` arriving with the video paused or user-paused, or between a play and its `playing` event, now arms (`armPending`) whether or not a hold is active; and the player's `play()` no longer resumes a held element.

Real bug or modeling error: replay the printed trace against content.ts. Each action name is one code step (`on` = `selector.onChange('on')`, `answer` = `chain.onLatencyChange`, `backstop` = `endHold` from `armTimer`). If the code does that, it is a real bug; if not, fix the model.
