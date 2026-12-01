// Warm-up hold ordering. Mirrors src/page/bridge.ts (HTMLMediaElement.prototype.play wrapper), src/content/content.ts (selector.onChange, endHold, 'playing' listener,
// chain.onLatencyChange) and src/content/warmup-hold.ts (hold, release, onPauseRequest).
module warmup {
  // true = fixed order (release only after the engine answer, or the ARM_WAIT_MS backstop); false = pre-fix (release on 'on').
  const ARM_FIRST: bool
  // true = page bridge play() wrapper refuses the player's play() while the element carries HOLD_ATTR (src/page/bridge.ts);
  // false = pre-round-2: the player's own play() resumed the held element.
  const REFUSE_PLAY: bool

  // selector.status.state (engine-select.ts SeparationChoiceState)
  var sel: str            // "off" | "warming" | "on" | "unavailable" | "stopped"
  var engine: str         // chain.latency.engine: "bypass" | "ml" (set by the worklet answer, not by setEngine)
  var vplaying: bool      // <video> is not paused
  var playingEvt: bool    // a 'playing' event is queued, listener has not run
  var held: bool          // WarmupHold.held !== null
  var spinner: bool       // 'warmup' reason shown (warmupSpinner)
  var armPending: bool    // content.ts armPending
  var timer: bool         // armTimer pending
  var timedOut: bool      // the ARM_WAIT_MS backstop released the hold before the answer
  var last: str

  action init = all {
    sel' = "off", engine' = "bypass", vplaying' = true, playingEvt' = false, held' = false,
    spinner' = false, armPending' = false, timer' = false, timedOut' = false, last' = "init",
  }

  // WarmupHold.hold(): a paused video is left alone; otherwise held and paused (onActiveChange(true) if newly held).
  pure def doHold(vp: bool, h: bool, sp: bool): (bool, bool, bool) =
    if (not(vp)) (vp, h, sp) else (false, true, true)
  // WarmupHold.release(): resume what hold() paused.
  pure def doRelease(vp: bool, h: bool, sp: bool): (bool, bool, bool) =
    if (h) (true, false, false) else (vp, h, sp)

  // selector.onChange for a new state `s` (engine value already `e`).
  action onChange(s: str, e: str, who: str): bool = {
    val toWarm = s == "warming"
    // armed on 'on' with the engine not yet 'ml', whether or not a hold is active (content.ts:91)
    val arm = ARM_FIRST and s == "on" and e != "ml"
    val hv = doHold(vplaying, held, spinner)
    val rv = doRelease(vplaying, held, spinner)
    all {
      sel' = s, engine' = e, last' = who,
      playingEvt' = playingEvt,
      armPending' = arm,
      timer' = arm,
      timedOut' = if (s == "warming" or s == "on") timedOut else false,
      vplaying' = if (toWarm) hv._1 else if (arm) vplaying else rv._1,
      held' = if (toWarm) hv._2 else if (arm) held else rv._2,
      spinner' = if (toWarm) hv._3 else if (arm) spinner else rv._3,
    }
  }

  action selWarming = all { sel != "warming", sel != "on", onChange("warming", "bypass", "warming") }
  action selOn = all { sel == "warming", onChange("on", "bypass", "on") }
  // off / unavailable / stopped; the engine falls back to bypass
  action selEnd = {
    nondet s = oneOf(Set("off", "unavailable", "stopped"))
    all { sel == "warming" or sel == "on", onChange(s, "bypass", "end") }
  }

  // worklet 'engine' message -> chain.onLatencyChange: armPending && engine == ml -> endHold()
  action engineAnswer = all {
    sel == "on", engine == "bypass",
    engine' = "ml", sel' = sel, playingEvt' = playingEvt, timedOut' = timedOut, last' = "answer",
    armPending' = false, timer' = if (armPending) false else timer,
    vplaying' = if (armPending) doRelease(vplaying, held, spinner)._1 else vplaying,
    held' = if (armPending) doRelease(vplaying, held, spinner)._2 else held,
    spinner' = if (armPending) doRelease(vplaying, held, spinner)._3 else spinner,
  }

  // armTimer fires (ARM_WAIT_MS): endHold(), may happen before the answer.
  action backstop = all {
    timer,
    timer' = false, armPending' = false, timedOut' = true,
    vplaying' = doRelease(vplaying, held, spinner)._1,
    held' = doRelease(vplaying, held, spinner)._2,
    spinner' = doRelease(vplaying, held, spinner)._3,
    sel' = sel, engine' = engine, playingEvt' = playingEvt, last' = "backstop",
  }

  // play, seek-to-play, new song, ad start/end, and the player's own play() call (it still believes it is playing
  // while the hold has the element paused): fires any time. While the element is held, the page bridge answers
  // the call as done and nothing starts (REFUSE_PLAY). Otherwise the element starts playing and 'playing' is queued.
  action play = all {
    vplaying' = if (held and REFUSE_PLAY) vplaying else true,
    playingEvt' = if (held and REFUSE_PLAY) playingEvt else true,
    last' = if (held) "playerPlay(held)" else "play",
    sel' = sel, engine' = engine, held' = held, spinner' = spinner, armPending' = armPending,
    timer' = timer, timedOut' = timedOut,
  }

  // 'playing' listener: holdWanted() = armPending || state == warming -> hold() (needs a playing video)
  action playingEvent = all {
    playingEvt,
    playingEvt' = false, last' = "playingEvent",
    vplaying' = if (armPending or sel == "warming") doHold(vplaying, held, spinner)._1 else vplaying,
    held' = if (armPending or sel == "warming") doHold(vplaying, held, spinner)._2 else held,
    spinner' = if (armPending or sel == "warming") doHold(vplaying, held, spinner)._3 else spinner,
    sel' = sel, engine' = engine, armPending' = armPending, timer' = timer, timedOut' = timedOut,
  }

  // user pause: held -> onPauseRequest (hold ends, spinner off, video stays paused, armPending untouched);
  // not held -> plain pause.
  action userPause = all {
    vplaying' = false, held' = false, spinner' = false, playingEvt' = playingEvt,
    last' = if (held) "userPause(held)" else "userPause",
    sel' = sel, engine' = engine, armPending' = armPending, timer' = timer, timedOut' = timedOut,
  }

  action step = any { selWarming, selOn, selEnd, engineAnswer, backstop, play, playingEvent, userPause }

  // (2) spinner shown iff hold active
  val spinnerIffHeld = spinner == held
  // a held video is paused
  val heldIsPaused = (held and not(playingEvt)) implies not(vplaying)
  // a held video is paused at every instant, including between a play() and its queued 'playing' event
  val heldIsPausedStrict = held implies not(vplaying)
  // (1) strict: the video never plays un-held while separated audio is not yet available
  // (the queued 'playing' event is excluded: the listener runs in the same task turn).
  val noPlayBeforeSeparated = not(vplaying and not(held) and not(playingEvt) and (sel == "warming" or (sel == "on" and engine != "ml")))
  // (1) narrowed to the two waits the fixed code actually guards
  val noPlayWhileWarming = not(vplaying and not(held) and not(playingEvt) and sel == "warming")
  val noPlayWhileArmed = not(vplaying and not(held) and not(playingEvt) and armPending)
  // (1) with the backstop exempt (original audio after ARM_WAIT_MS is the designed fallback)
  val noPlayBeforeSeparatedExceptBackstop = not(vplaying and not(held) and not(playingEvt) and not(timedOut) and (sel == "warming" or (sel == "on" and engine != "ml")))
}

module fixed { import warmup(ARM_FIRST = true, REFUSE_PLAY = true).* }
module prefix { import warmup(ARM_FIRST = false, REFUSE_PLAY = true).* }
// pre-round-2: no play() wrapper, the player's play() resumes the held element
module norefuse { import warmup(ARM_FIRST = true, REFUSE_PLAY = false).* }
