// Model of the segment-memory fallback ladder (src/ml/segmem.ts, ml-worker.ts, warmup.ts). Quint 0.34.0.
// One action = one code step. Abstract: gate results are per-plan device facts, late steps are a counter.
module segmem {
  // false = bug: a failed memory-on warm-up goes straight to "too slow" (no memory-off rung)
  const OFF_RUNG: bool
  // false = bug: the in-flight warm-up of a replaced plan is applied when it returns
  const DROP_STALE: bool
  // false = bug: a delay/model change rebuilds the plan but starts no new warm-up
  const RESTART_WARM: bool
  // false = bug: seek and track change leave the segmem cache filled
  const CLEAR_CACHE: bool
  // false = bug: a seek turns memory back on for the plan
  const SEEK_KEEPS_OFF: bool
  // late steps within the window that switch memory off (lead's pick 2); worklet bypass fires at 3
  const OFF_AT: int
  const BYPASS_AT: int
  // false = bug: Always on falls back to memory off when the memory-on warm-up fails
  const ON_NO_FALLBACK: bool
  // false = bug: late steps switch memory off in Always on
  const ON_NO_LATEOFF: bool
  // false = bug: Always off (or a file without memory) still runs the memory-on warm-up first
  const OFF_NO_MEMWARM: bool
  // false = bug: a mode change keeps the running plan (no fresh run)
  const MODE_RESTART: bool

  var last: str
  // Session memory: "auto" | "on" | "off" (src/shared/segmem-mode.ts); changed only by a mode change
  var mode: str
  // the installed file has no memory inputs (legacy file): only the memory-off rung, whatever the mode
  var legacy: bool
  // a memory-on warm-up ran for the current plan (bookkeeping)
  var memWarmed: bool
  // "warmMem" | "warmOff" | "play" | "tooSlow"
  var phase: str
  // plan generation: bumped at start and on every rebuilt plan (new Run or ladder rerun)
  var planGen: int
  // device facts for the current plan (memOnOk implies memOffOk), chosen when the plan is built
  var memOnOk: bool
  var memOffOk: bool
  // the current plan has a warm-up in flight; staleWarm = warm-ups of replaced plans still in flight
  var curWarm: bool
  var staleWarm: int
  // plan memory flag (SegmemState on)
  var mem: bool
  // this plan switched memory off mid-play
  var switchedOff: bool
  // late steps in the 10 s window
  var late: int
  // worklet 3-misses bypass fired while memory was still on (bookkeeping)
  var bypass: bool
  // segmem cache: filled flag and the content version it was filled for
  var cacheFull: bool
  var cacheVer: int
  // track/position version: bumped by seek and track change
  var contentVer: int
  // bookkeeping: a play step ran with memory on after a switch-off; a stale warm-up result was applied
  var memAfterOff: bool
  var staleApplied: bool

  // A plan is (re)built: ladder starts at the memory-on warm-up. Device facts for the new plan are nondeterministic.
  // The memory-on rung exists only for a memory file and not in Always off (OFF_NO_MEMWARM=false: bug, it runs anyway).
  pure def memRung(m: str, lg: bool): bool = (m != "off" and not(lg)) or not(OFF_NO_MEMWARM)

  action buildPlan(why: str, bumpContent: bool, newMode: str): bool = {
    nondet okOn = Set(true, false).oneOf()
    nondet okOff = Set(true, false).oneOf()
    nondet lg = Set(true, false).oneOf()
    all {
      last' = why, mode' = newMode, legacy' = lg, memWarmed' = false,
      phase' = if (memRung(newMode, lg)) "warmMem" else "warmOff", planGen' = planGen + 1,
      memOnOk' = (okOn and okOff), memOffOk' = okOff,
      curWarm' = RESTART_WARM, staleWarm' = if (curWarm and staleWarm < 2) staleWarm + 1 else staleWarm,
      mem' = memRung(newMode, lg), switchedOff' = false, late' = 0, bypass' = false,
      contentVer' = if (bumpContent) contentVer + 1 else contentVer,
      cacheFull' = if (CLEAR_CACHE) false else cacheFull, cacheVer' = cacheVer,
      memAfterOff' = memAfterOff, staleApplied' = staleApplied,
    }
  }

  action init = {
    nondet okOn = Set(true, false).oneOf()
    nondet okOff = Set(true, false).oneOf()
    nondet m = Set("auto", "on", "off").oneOf()
    nondet lg = Set(true, false).oneOf()
    all {
      last' = "init", mode' = m, legacy' = lg, memWarmed' = false, phase' = if (memRung(m, lg)) "warmMem" else "warmOff", planGen' = 0, memOnOk' = (okOn and okOff), memOffOk' = okOff,
      curWarm' = true, staleWarm' = 0, mem' = memRung(m, lg), switchedOff' = false, late' = 0, bypass' = false,
      cacheFull' = false, cacheVer' = 0, contentVer' = 0, memAfterOff' = false, staleApplied' = false,
    }
  }

  // warm-up of the current plan returns with the gate result for the rung it ran
  action warmDone = all {
    curWarm, phase == "warmMem" or phase == "warmOff",
    last' = "warmDone", mode' = mode, legacy' = legacy, memWarmed' = (memWarmed or phase == "warmMem"),
    if (phase == "warmMem") {
      if (memOnOk) all { phase' = "play", mem' = true, curWarm' = false }
      // Always on: a refused memory-on warm-up is "too slow", never memory off
      else if (OFF_RUNG and not(mode == "on" and ON_NO_FALLBACK)) all { phase' = "warmOff", mem' = false, curWarm' = true }
      else all { phase' = "tooSlow", mem' = false, curWarm' = false }
    } else {
      if (memOffOk) all { phase' = "play", mem' = false, curWarm' = false }
      else all { phase' = "tooSlow", mem' = false, curWarm' = false }
    },
    planGen' = planGen, memOnOk' = memOnOk, memOffOk' = memOffOk, staleWarm' = staleWarm,
    switchedOff' = switchedOff, late' = late, bypass' = bypass, cacheFull' = cacheFull, cacheVer' = cacheVer,
    contentVer' = contentVer, memAfterOff' = memAfterOff, staleApplied' = staleApplied,
  }

  // a warm-up of a replaced plan returns: must be discarded
  action staleDone = all {
    staleWarm > 0,
    last' = "staleDone", mode' = mode, legacy' = legacy, memWarmed' = memWarmed, staleWarm' = staleWarm - 1,
    // bug variant: the stale result overwrites the current plan
    phase' = if (DROP_STALE) phase else "play",
    mem' = if (DROP_STALE) mem else true,
    staleApplied' = if (DROP_STALE) staleApplied else true,
    curWarm' = if (DROP_STALE) curWarm else false,
    planGen' = planGen, memOnOk' = memOnOk, memOffOk' = memOffOk, switchedOff' = switchedOff, late' = late,
    bypass' = bypass, cacheFull' = cacheFull, cacheVer' = cacheVer, contentVer' = contentVer, memAfterOff' = memAfterOff,
  }

  // a normal play step; with memory on it fills the cache for the current position
  action playStep = all {
    phase == "play",
    last' = "playStep", mode' = mode, legacy' = legacy, memWarmed' = memWarmed,
    memAfterOff' = (memAfterOff or (switchedOff and mem)),
    cacheFull' = (cacheFull or mem), cacheVer' = if (mem) contentVer else cacheVer,
    phase' = phase, planGen' = planGen, memOnOk' = memOnOk, memOffOk' = memOffOk, curWarm' = curWarm,
    staleWarm' = staleWarm, mem' = mem, switchedOff' = switchedOff, late' = late, bypass' = bypass,
    contentVer' = contentVer, staleApplied' = staleApplied,
  }

  // a late step (slow step or splMiss). Memory-on plans at OFF_AT switch off; the worklet bypass fires at BYPASS_AT.
  action lateStep = all {
    phase == "play",
    last' = "lateStep", mode' = mode, legacy' = legacy, memWarmed' = memWarmed,
    late' = late + 1,
    if (mem and late + 1 >= OFF_AT and (mode == "auto" or (mode == "on" and not(ON_NO_LATEOFF)))) all {
      mem' = false, switchedOff' = true, cacheFull' = false,
    } else all {
      mem' = mem, switchedOff' = switchedOff, cacheFull' = cacheFull,
    },
    // bypass while memory is still on = memory-off did not fire first
    bypass' = (bypass or (mem and late + 1 >= BYPASS_AT and (mode == "on" or late + 1 < OFF_AT))),
    phase' = phase, planGen' = planGen, memOnOk' = memOnOk, memOffOk' = memOffOk, curWarm' = curWarm,
    staleWarm' = staleWarm, cacheVer' = cacheVer, contentVer' = contentVer, memAfterOff' = memAfterOff,
    staleApplied' = staleApplied,
  }

  // the 10 s window passes
  action windowExpire = all {
    phase == "play", late > 0,
    last' = "windowExpire", mode' = mode, legacy' = legacy, memWarmed' = memWarmed, late' = 0,
    phase' = phase, planGen' = planGen, memOnOk' = memOnOk, memOffOk' = memOffOk, curWarm' = curWarm,
    staleWarm' = staleWarm, mem' = mem, switchedOff' = switchedOff, bypass' = bypass, cacheFull' = cacheFull,
    cacheVer' = cacheVer, contentVer' = contentVer, memAfterOff' = memAfterOff, staleApplied' = staleApplied,
  }

  // seek: cache cleared, plan on/off state kept (bug variant SEEK_KEEPS_OFF=false turns memory back on)
  action seek = all {
    last' = "seek", mode' = mode, legacy' = legacy, memWarmed' = memWarmed, contentVer' = contentVer + 1,
    cacheFull' = if (CLEAR_CACHE) false else cacheFull,
    mem' = if (SEEK_KEEPS_OFF or phase != "play") mem else true,
    phase' = phase, planGen' = planGen, memOnOk' = memOnOk, memOffOk' = memOffOk, curWarm' = curWarm,
    staleWarm' = staleWarm, switchedOff' = switchedOff, late' = late, bypass' = bypass, cacheVer' = cacheVer,
    memAfterOff' = memAfterOff, staleApplied' = staleApplied,
  }

  // track change that does not rebuild the plan: cache cleared, state unchanged
  action trackChangeKeep = all {
    last' = "trackChangeKeep", mode' = mode, legacy' = legacy, memWarmed' = memWarmed, contentVer' = contentVer + 1,
    cacheFull' = if (CLEAR_CACHE) false else cacheFull,
    phase' = phase, planGen' = planGen, memOnOk' = memOnOk, memOffOk' = memOffOk, curWarm' = curWarm,
    staleWarm' = staleWarm, mem' = mem, switchedOff' = switchedOff, late' = late, bypass' = bypass,
    cacheVer' = cacheVer, memAfterOff' = memAfterOff, staleApplied' = staleApplied,
  }

  action step = any {
    warmDone, staleDone, playStep, lateStep, windowExpire, seek, trackChangeKeep,
    buildPlan("trackChangeRebuild", true, mode),  // track change that rebuilds the plan, ladder reruns
    buildPlan("delayChange", false, mode),        // new Run (delay-plan change, also mid-warm-up)
    buildPlan("modelChange", false, mode),        // new Run (model change)
    modeChange,
  }

  // Session memory changed while separating: a fresh Run with the new mode (MODE_RESTART=false: bug, the old plan keeps running)
  action modeChange = {
    nondet m = Set("auto", "on", "off").oneOf()
    all {
      m != mode,
      if (MODE_RESTART) buildPlan("modeChange", false, m)
      else all {
        last' = "modeChange", mode' = m,
        phase' = phase, planGen' = planGen, memOnOk' = memOnOk, memOffOk' = memOffOk, curWarm' = curWarm,
        staleWarm' = staleWarm, mem' = mem, switchedOff' = switchedOff, late' = late, bypass' = bypass,
        cacheFull' = cacheFull, cacheVer' = cacheVer, contentVer' = contentVer, memAfterOff' = memAfterOff,
        staleApplied' = staleApplied, legacy' = legacy, memWarmed' = memWarmed,
      },
    }
  }

  // 1: after a switch-off the plan never has memory on and never plays with it
  val noMemAfterOff = not(memAfterOff) and (switchedOff implies not(mem))
  // 2: a filled cache belongs to the current track/position, and exists only with memory on
  val noStaleCache = cacheFull implies (cacheVer == contentVer and mem)
  // 3: "too slow" only when memory-off would not pass either
  // (promise changed on purpose: Always on on a memory file ends in "too slow" when memory-on fails, memory-off or not)
  val tooSlowOnlyIfOffFails = (phase == "tooSlow") implies (not(memOffOk) or (mode == "on" and not(legacy) and not(memOnOk)))
  // 4: no stuck state: a warm-up phase has its own warm-up in flight, and no stale result overwrote a plan
  val noStuck = ((phase == "warmMem" or phase == "warmOff") implies curWarm) and not(staleApplied)
  // 5: memory-off fires before the worklet bypass
  // (Always on has no switch-off: its late steps meet the worklet bypass with memory on, by design)
  val noBypassWithMem = bypass implies (not(mem) or mode == "on")
  // memory off means an empty cache (bit-identical to the shipped path)
  val memOffEmpty = not(mem) implies not(cacheFull)

  // 7: Always on on a memory file never reaches memory off: no memory-off warm-up, no play without memory, no switch-off
  val onNeverOff = (mode == "on" and not(legacy)) implies (phase != "warmOff" and not(phase == "play" and not(mem)) and not(switchedOff))
  // 8: Always off (and a file without memory) never runs a memory-on warm-up and never has memory on
  val offNeverMem = (mode == "off" or legacy) implies (not(memWarmed) and not(mem) and phase != "warmMem")

  // witnesses (must fail = the state is reachable)
  val neverPlays = phase != "play"
  val neverTooSlow = phase != "tooSlow"
  val neverMemPlay = not(phase == "play" and mem)
  val neverOffPlay = not(phase == "play" and not(mem) and not(switchedOff))
  val neverSwitchedOff = not(switchedOff)
  val neverOnTooSlow = not(mode == "on" and not(legacy) and phase == "tooSlow" and memOffOk)
  val neverOnMemPlay = not(mode == "on" and not(legacy) and phase == "play" and mem)
  val neverOffModePlay = not(mode == "off" and phase == "play")
  val neverLegacyOnPlay = not(mode == "on" and legacy and phase == "play")
}

module fixed { import segmem(OFF_RUNG = true, DROP_STALE = true, RESTART_WARM = true, CLEAR_CACHE = true, SEEK_KEEPS_OFF = true, OFF_AT = 2, BYPASS_AT = 3, ON_NO_FALLBACK = true, ON_NO_LATEOFF = true, OFF_NO_MEMWARM = true, MODE_RESTART = true).* }
// Bug variants, each must fail one invariant.
module nooffrung { import segmem(OFF_RUNG = false, DROP_STALE = true, RESTART_WARM = true, CLEAR_CACHE = true, SEEK_KEEPS_OFF = true, OFF_AT = 2, BYPASS_AT = 3, ON_NO_FALLBACK = true, ON_NO_LATEOFF = true, OFF_NO_MEMWARM = true, MODE_RESTART = true).* }
module applystale { import segmem(OFF_RUNG = true, DROP_STALE = false, RESTART_WARM = true, CLEAR_CACHE = true, SEEK_KEEPS_OFF = true, OFF_AT = 2, BYPASS_AT = 3, ON_NO_FALLBACK = true, ON_NO_LATEOFF = true, OFF_NO_MEMWARM = true, MODE_RESTART = true).* }
module norestart { import segmem(OFF_RUNG = true, DROP_STALE = true, RESTART_WARM = false, CLEAR_CACHE = true, SEEK_KEEPS_OFF = true, OFF_AT = 2, BYPASS_AT = 3, ON_NO_FALLBACK = true, ON_NO_LATEOFF = true, OFF_NO_MEMWARM = true, MODE_RESTART = true).* }
module nocacheclear { import segmem(OFF_RUNG = true, DROP_STALE = true, RESTART_WARM = true, CLEAR_CACHE = false, SEEK_KEEPS_OFF = true, OFF_AT = 2, BYPASS_AT = 3, ON_NO_FALLBACK = true, ON_NO_LATEOFF = true, OFF_NO_MEMWARM = true, MODE_RESTART = true).* }
module seekon { import segmem(OFF_RUNG = true, DROP_STALE = true, RESTART_WARM = true, CLEAR_CACHE = true, SEEK_KEEPS_OFF = false, OFF_AT = 2, BYPASS_AT = 3, ON_NO_FALLBACK = true, ON_NO_LATEOFF = true, OFF_NO_MEMWARM = true, MODE_RESTART = true).* }
module latethreshold { import segmem(OFF_RUNG = true, DROP_STALE = true, RESTART_WARM = true, CLEAR_CACHE = true, SEEK_KEEPS_OFF = true, OFF_AT = 4, BYPASS_AT = 3, ON_NO_FALLBACK = true, ON_NO_LATEOFF = true, OFF_NO_MEMWARM = true, MODE_RESTART = true).* }
module onfallback { import segmem(OFF_RUNG = true, DROP_STALE = true, RESTART_WARM = true, CLEAR_CACHE = true, SEEK_KEEPS_OFF = true, OFF_AT = 2, BYPASS_AT = 3, ON_NO_FALLBACK = false, ON_NO_LATEOFF = true, OFF_NO_MEMWARM = true, MODE_RESTART = true).* }
module onlateoff { import segmem(OFF_RUNG = true, DROP_STALE = true, RESTART_WARM = true, CLEAR_CACHE = true, SEEK_KEEPS_OFF = true, OFF_AT = 2, BYPASS_AT = 3, ON_NO_FALLBACK = true, ON_NO_LATEOFF = false, OFF_NO_MEMWARM = true, MODE_RESTART = true).* }
module offmemwarm { import segmem(OFF_RUNG = true, DROP_STALE = true, RESTART_WARM = true, CLEAR_CACHE = true, SEEK_KEEPS_OFF = true, OFF_AT = 2, BYPASS_AT = 3, ON_NO_FALLBACK = true, ON_NO_LATEOFF = true, OFF_NO_MEMWARM = false, MODE_RESTART = true).* }
module modekeep { import segmem(OFF_RUNG = true, DROP_STALE = true, RESTART_WARM = true, CLEAR_CACHE = true, SEEK_KEEPS_OFF = true, OFF_AT = 2, BYPASS_AT = 3, ON_NO_FALLBACK = true, ON_NO_LATEOFF = true, OFF_NO_MEMWARM = true, MODE_RESTART = false).* }
