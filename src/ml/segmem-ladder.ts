// Segment-memory fallback, pure logic (spec: docs/formal-verification/segmem-fallback/). No ORT, no worker: the ML worker passes
// in the warm-up and reads the answer, so Node tests drive every rung and switch.

/** Late steps within LATE_WINDOW_MS that switch memory off; the worklet bypasses at 3 in 10 s (src/worklet/core.ts), so this fires first. */
export const LATE_OFF_AT = 2;
export const LATE_WINDOW_MS = 10_000;

export type LadderMode = 'on' | 'off' | 'slow' | 'stale';

/**
 * The start ladder of one plan. `warm(memory)` runs a warm-up with memory on or off (same session, no reload) and says whether the gate passed;
 * the first warm-up (memory on) may already have run, the caller then returns its result. A memory file tries memory on, then memory off; a
 * file without memory only the second rung. 'slow' = today's "too slow" path, only when memory off failed too. `current()` false after a
 * warm-up = the plan was replaced meanwhile (delay or model change): its result is discarded ('stale').
 */
export async function runLadder(memoryFile: boolean, memoryAllowed: boolean, warm: (memory: boolean) => Promise<boolean>, current: () => boolean = () => true): Promise<LadderMode> {
  if (memoryFile && memoryAllowed) {
    const ok = await warm(true);
    if (!current()) return 'stale';
    if (ok) return 'on';
  }
  const ok = await warm(false);
  if (!current()) return 'stale';
  return ok ? 'off' : 'slow';
}

/** Counts late steps of one plan; says once when memory has to go off. Never switches back on (a new plan makes a new one). */
export class LateGate {
  private times: number[] = [];
  private off = false;

  constructor(private readonly offAt = LATE_OFF_AT, private readonly windowMs = LATE_WINDOW_MS) {}

  /** A late step at `nowMs` (the existing slow-step signal). True exactly once: the step that reaches `offAt` in the window. */
  late(nowMs: number): boolean {
    if (this.off) return false;
    this.times = this.times.filter((t) => nowMs - t < this.windowMs);
    this.times.push(nowMs);
    if (this.times.length < this.offAt) return false;
    this.off = true;
    return true;
  }

  get switchedOff(): boolean {
    return this.off;
  }
}
