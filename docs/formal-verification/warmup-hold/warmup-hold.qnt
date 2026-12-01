// Warm-up hold ordering. Mirrors src/page/bridge.ts (HTMLMediaElement.prototype.play wrapper), src/content/content.ts (selector.onChange, endHold, 'playing' listener,
// chain.onLatencyChange) and src/content/warmup-hold.ts (hold, release, onPauseRequest).
module warmup {
  // true = fixed order (release only after the engine answer, or the ARM_WAIT_MS backstop); false = pre-fix (release on 'on').
  const ARM_FIRST: bool
  // true = page bridge play() wrapper refuses the player's play() while the element carries HOLD_ATTR (src/page/bridge.ts);
  // false = pre-round-2: the player's own play() resumed the held element.
  const REFUSE_PLAY: bool
  // true = delay-change restart freezes the overlay and drops its old queue (DelayedVideo); false = overlay keeps playing out its old queue during the hold.
  const FREEZE: bool
  // true = restart seeks the video to T - D_old (the position last heard/shown); false = seeks back only by the added delay (D_new - D_old).
  const SEEK_EXACT: bool
  // true = push() calls syncDelay while the hold is active or the engine is warming (old: overlay delay chases the bypass latency);
  // false = push() skips syncDelay then; the old overlay delay is kept through the hold (content.ts push()).
  const SYNC_WARM: bool
  // true = chain.onLatencyChange applies the engine's delay (syncDelay) before endHold() releases; false = release without applying it.
  const APPLY_ANSWER: bool
  // true = endHold() applies the chain's current delay (syncDelay) before release when the delay was frozen (content.ts endHold wasFrozen),
  // so the ARM_WAIT_MS backstop too; false = backstop releases without it (old).
  const APPLY_BACKSTOP: bool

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
  // delay-change restart (Separate mode). Positions are abstract frame counts.
  var vpos: int           // <video> currentTime (T)
  var shown: int          // position of the picture the overlay shows = position of the sound heard (D_old behind T in steady state)
  var qlen: int           // frames queued in the overlay, not yet shown (steady state: qlen == D)
  var D: int              // picture/sound delay in force
  var rs: bool            // a delay-change restart happened and has not been closed by rsDone
  var silent: bool        // sticky: a picture advanced while a restart was still waiting for separated sound
  // overlay delay (overlay.delayMs), abstract units. Engine latency: ml -> dml, bypass -> 0 (wantedDelayMs(chain.latency.videoDelayMs)).
  var ov: int
  var dml: int            // the ML engine's picture delay (fixed per run)
  var ovMoved: bool       // sticky: push() changed the overlay delay while the hold was active or the engine warming
  var relBad: bool        // sticky: a hold ended with the delay frozen (answer or backstop) while the overlay delay != the chain's current latency

  action init = {
   nondet d0 = oneOf(Set(1, 2, 3))
   nondet m0 = oneOf(Set(1, 2, 3))
   all {
    sel' = "off", engine' = "bypass", vplaying' = true, playingEvt' = false, held' = false,
    spinner' = false, armPending' = false, timer' = false, timedOut' = false, last' = "init",
    vpos' = 0, shown' = 0, qlen' = 0, D' = d0, rs' = false, silent' = false,
    ov' = 0, dml' = m0, ovMoved' = false, relBad' = false,
   }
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
    // the bypass delay is applied (push() syncDelay after selector.update, or the bypassPending hold) no later than the release
    all { sel == "warming" or sel == "on", onChange(s, "bypass", "end"), ov' = 0, dml' = dml, ovMoved' = ovMoved, relBad' = relBad }
  }

  // worklet 'engine' message -> chain.onLatencyChange: armPending && engine == ml -> endHold()
  action engineAnswer = all {
    sel == "on", engine == "bypass",
    engine' = "ml", sel' = sel, playingEvt' = playingEvt, timedOut' = timedOut, last' = "answer",
    armPending' = false, timer' = if (armPending) false else timer,
    // chain.onLatencyChange: syncDelay(ml latency) first, then endHold() -- atomic from the model's view
    ov' = if (APPLY_ANSWER) dml else ov, dml' = dml, ovMoved' = ovMoved,
    relBad' = (relBad or (armPending and (if (APPLY_ANSWER) dml else ov) != dml)),
    vplaying' = if (armPending) doRelease(vplaying, held, spinner)._1 else vplaying,
    held' = if (armPending) doRelease(vplaying, held, spinner)._2 else held,
    spinner' = if (armPending) doRelease(vplaying, held, spinner)._3 else spinner,
  }

  // armTimer fires (ARM_WAIT_MS): endHold(), may happen before the answer.
  // endHold(): wasFrozen (armPending) -> syncDelay() to the chain's current latency (bypass 0, or ml if it answered), then release.
  action backstop = all {
    timer,
    ov' = if (APPLY_BACKSTOP) (if (engine == "ml") dml else 0) else ov, dml' = dml, ovMoved' = ovMoved,
    relBad' = (relBad or (armPending and (if (APPLY_BACKSTOP) (if (engine == "ml") dml else 0) else ov) != (if (engine == "ml") dml else 0))),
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

  // restart waiting for separated sound at the new delay: hold active, armed for the answer, or engine still warming
  pure def rsAct(r: bool, h: bool, ap: bool, st: str): bool = r and (h or ap or st == "warming")

  // a finished restart episode is closed (rsDone) before anything else happens, so a later warm-up is not mistaken for it
  action keep = all { rs implies rsAct(rs, held, armPending, sel), vpos' = vpos, shown' = shown, qlen' = qlen, D' = D, rs' = rs, silent' = silent }

  // content.ts onDelayChange -> engine-select restart (src/content/audio/engine-select.ts ~130-150): while playing in 'on'/'ml' and the
  // delay budget changes (grow or shrink), engine -> bypass, state -> warming (hold pauses the video), DelayedVideo seeks the video to
  // T - D_old and freezes the overlay on that frame, dropping the old queue.
  action restart = {
    nondet dn = oneOf(Set(1, 2, 3).exclude(Set(D)))
    all {
      sel == "on", engine == "ml", vplaying, not(held), not(playingEvt), not(rs), qlen == D,
      onChange("warming", "bypass", "restart"),
      vpos' = if (SEEK_EXACT) vpos - D else vpos - (dn - D),
      shown' = shown,
      qlen' = if (FREEZE) 0 else qlen,
      D' = dn, rs' = true, silent' = silent,
    }
  }

  // video plays on: one more frame queued in the overlay. During a restart wait this is a picture advancing without separated sound.
  action tick = all {
    vplaying, not(held), not(playingEvt), vpos < 6, rs implies rsAct(rs, held, armPending, sel),
    vpos' = vpos + 1, qlen' = qlen + 1, shown' = shown, D' = D, rs' = rs,
    silent' = (silent or rsAct(rs, held, armPending, sel)),
    sel' = sel, engine' = engine, vplaying' = vplaying, playingEvt' = playingEvt, held' = held, spinner' = spinner,
    armPending' = armPending, timer' = timer, timedOut' = timedOut, last' = "tick",
  }

  // overlay shows the next queued frame once the queue is longer than the delay. Frozen (disabled) during a restart wait when FREEZE.
  action ovStep = all {
    qlen > D, rs implies rsAct(rs, held, armPending, sel), (not(rsAct(rs, held, armPending, sel)) or not(FREEZE)),
    shown' = shown + 1, qlen' = qlen - 1, vpos' = vpos, D' = D, rs' = rs,
    silent' = (silent or rsAct(rs, held, armPending, sel)),
    sel' = sel, engine' = engine, vplaying' = vplaying, playingEvt' = playingEvt, held' = held, spinner' = spinner,
    armPending' = armPending, timer' = timer, timedOut' = timedOut, last' = "ovStep",
  }

  // restart episode over (hold released): the overlay resumes
  action rsDone = all {
    rs, not(rsAct(rs, held, armPending, sel)), rs' = false,
    vpos' = vpos, shown' = shown, qlen' = qlen, D' = D, silent' = silent,
    sel' = sel, engine' = engine, vplaying' = vplaying, playingEvt' = playingEvt, held' = held, spinner' = spinner,
    armPending' = armPending, timer' = timer, timedOut' = timedOut, last' = "rsDone",
  }

  // overlay delay untouched by an action
  action ovKeep = all { ov' = ov, dml' = dml, ovMoved' = ovMoved, relBad' = relBad }

  // content.ts push() -> syncDelay(): fires any time (settings change, device change). Fixed code skips it while the hold is
  // active or the engine is warming, so the overlay keeps the delay from before the hold.
  action push = {
    val skip = (held or sel == "warming") and not(SYNC_WARM)
    val want = if (engine == "ml") dml else 0
    all {
      ov' = if (skip) ov else want, dml' = dml, relBad' = relBad,
      ovMoved' = (ovMoved or ((held or sel == "warming") and want != ov and not(skip))),
      last' = "push",
      sel' = sel, engine' = engine, vplaying' = vplaying, playingEvt' = playingEvt, held' = held, spinner' = spinner,
      armPending' = armPending, timer' = timer, timedOut' = timedOut,
      vpos' = vpos, shown' = shown, qlen' = qlen, D' = D, rs' = rs, silent' = silent,
    }
  }

  action step = any {
    all { selWarming, keep, ovKeep }, all { selOn, keep, ovKeep }, all { selEnd, keep }, all { engineAnswer, keep }, all { backstop, keep },
    all { play, keep, ovKeep }, all { playingEvent, keep, ovKeep }, all { userPause, keep, ovKeep },
    all { restart, ovKeep }, all { tick, ovKeep }, all { ovStep, ovKeep }, all { rsDone, ovKeep }, push,
  }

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

  // restart: no picture advances while the restart waits for separated sound (no silent picture)
  val noSilentPicture = not(silent)
  // restart: resume position is T - D_old = the position last heard/shown: never ahead (no media skipped) nor behind (no repeat)
  val resumeAtHeard = rsAct(rs, held, armPending, sel) implies (vpos == shown)
  val pictureNotAheadOfVideo = shown <= vpos
  // overlay delay: push() never moves it while the hold is active or the engine warming (old delay kept through the hold)
  val overlayKeptWhileHeld = not(ovMoved)
  // overlay delay: at every hold end with the delay frozen (ml answer, ARM_WAIT_MS backstop) it equals the chain's current latency (applied before the release)
  val delayAtRelease = not(relBad)
}

module fixed { import warmup(ARM_FIRST = true, REFUSE_PLAY = true, FREEZE = true, SEEK_EXACT = true, SYNC_WARM = false, APPLY_ANSWER = true, APPLY_BACKSTOP = true).* }
module prefix { import warmup(ARM_FIRST = false, REFUSE_PLAY = true, FREEZE = true, SEEK_EXACT = true, SYNC_WARM = false, APPLY_ANSWER = true, APPLY_BACKSTOP = true).* }
// pre-round-2: no play() wrapper, the player's play() resumes the held element
module norefuse { import warmup(ARM_FIRST = true, REFUSE_PLAY = false, FREEZE = true, SEEK_EXACT = true, SYNC_WARM = false, APPLY_ANSWER = true, APPLY_BACKSTOP = true).* }
// bugged restart: overlay keeps playing out its old queue during the hold
module nofreeze { import warmup(ARM_FIRST = true, REFUSE_PLAY = true, FREEZE = false, SEEK_EXACT = true, SYNC_WARM = false, APPLY_ANSWER = true, APPLY_BACKSTOP = true).* }
// bugged restart: seek by the added delay only instead of T - D_old
module seekdelta { import warmup(ARM_FIRST = true, REFUSE_PLAY = true, FREEZE = true, SEEK_EXACT = false, SYNC_WARM = false, APPLY_ANSWER = true, APPLY_BACKSTOP = true).* }
// old push(): syncDelay while the hold is active or warming (overlay chases the bypass latency during the hold)
module syncwarm { import warmup(ARM_FIRST = true, REFUSE_PLAY = true, FREEZE = true, SEEK_EXACT = true, SYNC_WARM = true, APPLY_ANSWER = true, APPLY_BACKSTOP = true).* }
// bugged: ml answer releases the hold without applying the ml delay
module noapply { import warmup(ARM_FIRST = true, REFUSE_PLAY = true, FREEZE = true, SEEK_EXACT = true, SYNC_WARM = false, APPLY_ANSWER = false, APPLY_BACKSTOP = true).* }
// bugged: ARM_WAIT_MS backstop releases without applying the chain's delay (before endHold's wasFrozen sync)
module nobackstopsync { import warmup(ARM_FIRST = true, REFUSE_PLAY = true, FREEZE = true, SEEK_EXACT = true, SYNC_WARM = false, APPLY_ANSWER = true, APPLY_BACKSTOP = false).* }
