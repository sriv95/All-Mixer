---
name: deferred-end-formal-check
description: Rechecks the deferEnd model (hold the video end for delayMs, spinner while held, no hold on an ad end). Use after changing src/content/deferred-end.ts or the ad-showing check it uses.
---

# deferEnd model

Property: (1) an ad end is never held and never shows the spinner; (2) a real main-video end with delay > 0 is still held; (3) seeking, emptied and loadstart clear the timer and the spinner; (4) the spinner is on only while a timer is armed. Harm: the spinner stays up and the page looks stuck after an ad, or the tail of the song is cut when the next clip loads.

Coverage: `deferEnd` in src/content/deferred-end.ts: `onEnd`, `wait`, the timer callback, `drop`, `onPauseRequest`, `onCancel`, `CANCEL_EVENTS`. Steps: `naturalEnd` (video.ended becomes true), `evPause`, `evEnded`, `timerFire`, `pauseRequest`, `seeking`, `emptied`, `loadstart` (new src, kind ad or main), `setDelay` (delayMs() > 0 flips). The ad check (`.html5-video-player` has neither `ad-showing` nor `ad-interrupting`) is the constant `AD_GUARD` and the state `kind`. Invariants: `noAdHold`, `mainEndHeld`, `cancelClears`, `spinnerOnlyWithTimer`. Bug variants that must fail: `noguard` (no ad check, fails `noAdHold`), `nocancel` (cancel events do not drop, fails `cancelClears`), `nomainhold` (a guard that also skips main ends, fails `mainEndHeld`).

Not modelled: the target check (events from other elements), the `replaying` flag (the replay after the timer or a pause request is not held again), the `ended` replay's effect on the player, real timer length, and the class lag between an ad end and the ad-showing class clearing (the model keeps them equal). `pauseRequest` and `timerFire` do not set `ended`.

Sync commit: 85fa624; checked against src/content/deferred-end.ts in the fix/spinner-reload-stray worktree.

Rerun: `docs/formal-verification/deferred-end/run.sh` (fast, `quint run` 20000 samples, 12 steps, about 9 s; Quint 0.34.0 installed to `~/.cache/quint-npm`). `--full` = `quint verify` (needs a JVM), only with user approval before a merge or PR. Exit 0 all expectations met, 1 an expectation differs, 2 setup or tool error, 3 timeout (`DEFERRED_END_TIMEOUT`, default 50 s, kills the whole process group).

Real bug or modeling error: replay the printed trace against deferred-end.ts. Each action name is one code step. If the code does that, it is a real bug; if not, fix the model.
