// Model of deferEnd (src/content/deferred-end.ts): hold the video's end for delayMs, spinner via onWait.
// One action = one code step. Quint 0.34.0.
module deferEnd {
  // true: onEnd skips the hold while an ad shows (.html5-video-player has ad-showing or ad-interrupting).
  const AD_GUARD: bool
  // true: cancel listeners (seeking, emptied, loadstart) call drop(). false = bug variant.
  const CANCELS: bool
  // true: a real main-video end is held. false = bug variant (a guard that also skips main ends).
  const HOLD_MAIN: bool

  // The event the code is handling or last handled. Used by the cancel invariant.
  var last: str
  // What the single <video> element is playing: "ad" or "main". ad-showing class is true exactly while "ad".
  var kind: str
  // video.ended
  var ended: bool
  // The end sequence the browser fires after the video ends: pause, then ended.
  var phase: str            // "idle" | "pause" | "ended" | "done"
  // delayMs() > 0 right now (changes at any time)
  var delayPos: bool
  // timer !== undefined
  var timer: bool
  // onWait state last reported: true after onWait(true), false after onWait(false)
  var spinner: bool
  // Bookkeeping, not in the code: an ad-end event was stopped (held) or armed a timer
  var adHeld: bool
  // Bookkeeping: a main 'ended' event with delay>0 and no timer failed to arm the timer
  var mainMissed: bool

  action init = all {
    last' = "init", kind' = "ad", ended' = false, phase' = "idle", delayPos' = true,
    timer' = false, spinner' = false, adHeld' = false, mainMissed' = false,
  }
  // drop(): clears the timer, onWait(false) only if one was armed
  def dropTimer = { timer: false, spinner: if (timer) false else spinner }

  // onEnd conditions (not replaying, target is the video, video.ended, delayMs() > 0) plus the guard
  def holds = ended and delayPos and not(AD_GUARD and kind == "ad") and not(not(HOLD_MAIN) and kind == "main")

  // The video reaches its end: ended = true, then 'pause', then 'ended' fire.
  action naturalEnd = all {
    phase == "idle" or phase == "done", not(ended),
    last' = "naturalEnd", ended' = true, phase' = "pause",
    kind' = kind, delayPos' = delayPos, timer' = timer, spinner' = spinner, adHeld' = adHeld, mainMissed' = mainMissed,
  }

  // 'pause' capture listener: onEnd stops it when holding. Never arms the timer.
  action evPause = all {
    phase == "pause",
    last' = "pause", phase' = "ended",
    adHeld' = (adHeld or (holds and kind == "ad")),
    kind' = kind, ended' = ended, delayPos' = delayPos, timer' = timer, spinner' = spinner, mainMissed' = mainMissed,
  }

  // 'ended' capture listener: onEnd stops it and arms the timer (wait) if none is armed.
  action evEnded = all {
    phase == "ended",
    last' = "ended", phase' = "done",
    if (holds and not(timer)) all {
      timer' = true, spinner' = true,
    } else all {
      timer' = timer, spinner' = spinner,
    },
    adHeld' = (adHeld or (holds and kind == "ad")),
    mainMissed' = (mainMissed or (kind == "main" and ended and delayPos and not(timer) and not(holds))),
    kind' = kind, ended' = ended, delayPos' = delayPos,
  }

  // timer callback: timer = undefined, onWait(false), if video.ended fire pause + ended (replaying, not held again)
  action timerFire = all {
    timer,
    last' = "timerFire", timer' = false, spinner' = false,
    kind' = kind, ended' = ended, phase' = phase, delayPos' = delayPos, adHeld' = adHeld, mainMissed' = mainMissed,
  }

  // PAUSE_REQUEST_EVENT: drop() and fire pause, only while a timer is armed
  action pauseRequest = all {
    timer,
    last' = "pauseRequest", timer' = false, spinner' = false,
    kind' = kind, ended' = ended, phase' = phase, delayPos' = delayPos, adHeld' = adHeld, mainMissed' = mainMissed,
  }

  // seeking: the browser clears video.ended, then the cancel listener runs
  action seeking = all {
    last' = "seeking", ended' = false,
    timer' = if (CANCELS) false else timer,
    spinner' = if (CANCELS and timer) false else spinner,
    kind' = kind, phase' = phase, delayPos' = delayPos, adHeld' = adHeld, mainMissed' = mainMissed,
  }

  // source change (ad to main or main to ad): emptied, then loadstart with the new src. Each clears video.ended.
  action emptied = all {
    last' = "emptied", ended' = false,
    timer' = if (CANCELS) false else timer,
    spinner' = if (CANCELS and timer) false else spinner,
    kind' = kind, phase' = phase, delayPos' = delayPos, adHeld' = adHeld, mainMissed' = mainMissed,
  }
  action loadstart = {
    nondet k = Set("ad", "main").oneOf()
    all {
      last' = "loadstart", ended' = false, kind' = k,
      timer' = if (CANCELS) false else timer,
      spinner' = if (CANCELS and timer) false else spinner,
      phase' = phase, delayPos' = delayPos, adHeld' = adHeld, mainMissed' = mainMissed,
    }
  }

  // delayMs() flips between >0 and 0 (delay changes while playing)
  action setDelay = {
    nondet d = Set(true, false).oneOf()
    all {
      last' = "setDelay", delayPos' = d,
      kind' = kind, ended' = ended, phase' = phase, timer' = timer, spinner' = spinner, adHeld' = adHeld, mainMissed' = mainMissed,
    }
  }

  action step = any {
    naturalEnd, evPause, evEnded, timerFire, pauseRequest, seeking, emptied, loadstart, setDelay,
  }

  // 1: no hold and no spinner caused by an ad end
  val noAdHold = not(adHeld)
  // 2: a real main-video end with delay>0 is held
  val mainEndHeld = not(mainMissed)
  // 3: any cancel event clears the timer and the spinner
  val cancelClears = (last == "seeking" or last == "emptied" or last == "loadstart") implies (not(timer) and not(spinner))
  // 4: the spinner is on only while a timer is armed
  val spinnerOnlyWithTimer = spinner implies timer
}

module fixed { import deferEnd(AD_GUARD = true, CANCELS = true, HOLD_MAIN = true).* }
// Bug variants, each must fail one invariant.
module noguard { import deferEnd(AD_GUARD = false, CANCELS = true, HOLD_MAIN = true).* }
module nocancel { import deferEnd(AD_GUARD = true, CANCELS = false, HOLD_MAIN = true).* }
module nomainhold { import deferEnd(AD_GUARD = true, CANCELS = true, HOLD_MAIN = false).* }
