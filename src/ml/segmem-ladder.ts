// Segment-memory fallback, pure logic (spec: docs/formal-verification/segmem-fallback/). No ORT, no worker: the ML worker passes
// in the warm-up and reads the answer, so Node tests drive every rung and switch.
import type { SegmemMode } from '../shared/segmem-mode';

/** Late steps within LATE_WINDOW_MS that switch memory off; the worklet bypasses at 3 in 10 s (src/worklet/core.ts), so this fires first. */
export const LATE_OFF_AT = 2;
export const LATE_WINDOW_MS = 10_000;


export type LadderMode = 'on' | 'off' | 'slow' | 'stale';

/**
 * The start ladder of one plan. `warm(memory)` runs a warm-up with memory on or off (same session, no reload) and says whether the gate passed;
 * the first warm-up (memory on) may already have run, the caller then returns its result. A memory file tries memory on, then memory off; a
 * file without memory only the second rung. 'slow' = today's "too slow" path, only when memory off failed too. `current()` false after a
 * warm-up = the plan was replaced meanwhile (delay or model change): its result is discarded ('stale').
 * `mode` (Session memory): 'auto' as above; 'on' never falls back to memory off (a memory file whose memory-on warm-up fails is 'slow'; a file without
 * memory plays as today); 'off' never runs the memory-on warm-up.
 */
export async function runLadder(memoryFile: boolean, memoryAllowed: boolean, warm: (memory: boolean) => Promise<boolean>, current: () => boolean = () => true, mode: SegmemMode = 'auto'): Promise<LadderMode> {
  if (memoryFile && memoryAllowed && mode !== 'off') {
    const ok = await warm(true);
    if (!current()) return 'stale';
    if (ok) return 'on';
    if (mode === 'on') return 'slow';
  }
  const ok = await warm(false);
  if (!current()) return 'stale';
  return ok ? 'off' : 'slow';
}

export interface LadderPlan<G> {
  /** The geometry, or null when neither rung can plan one (today's "too slow"). */
  g: G | null;
  /** The base step the plan came from (memory-on, or memory-off after the memory-on base refused). */
  baseMs: number;
  /** The memory-on rung is still to run on this plan (false = planned from the memory-off base: only the memory-off rung). */
  memoryAllowed: boolean;
  /** The memory-on base found no plan (the log line `ladder on-refused stage=plan`). */
  onRefused: boolean;
}

/**
 * The plan gate follows the ladder (spec: tooSlowOnlyIfOffFails). `plan(baseMs)` is the geometry search. A memory file plans from the
 * memory-on base first; if that finds nothing, the memory-off base (`offBase()`, a re-measure with memory off) plans instead, and the
 * plan then only has the memory-off rung. A file without memory, or memory forced off, plans from `onBase` only (today's path).
 * Session memory 'on' and 'off' never re-measure with memory off: 'on' has no memory-off rung, 'off' has no memory-on one.
 */
export async function planWithLadder<G>(memoryFile: boolean, memoryAllowed: boolean, onBase: number, offBase: (() => Promise<number>) | undefined, plan: (baseMs: number) => G | null, mode: SegmemMode = 'auto'): Promise<LadderPlan<G>> {
  const g = plan(onBase);
  if (g || !memoryFile || !memoryAllowed || !offBase || mode !== 'auto') return { g, baseMs: onBase, memoryAllowed: true, onRefused: false };
  const base = await offBase();
  return { g: plan(base), baseMs: base, memoryAllowed: false, onRefused: true };
}

/** Counts late steps of one plan; says once when memory has to go off. Never switches back on (a new plan makes a new one). */
export class LateGate {
  private times: number[] = [];
  private off = false;

  /** Only 'auto' switches memory off: 'on' never does (late steps then reach the worklet's bypass), 'off' has no memory to switch. */
  constructor(private readonly offAt = LATE_OFF_AT, private readonly windowMs = LATE_WINDOW_MS, private readonly mode: SegmemMode = 'auto') {}

  /** A late step at `nowMs` (the existing slow-step signal). True exactly once: the step that reaches `offAt` in the window. */
  late(nowMs: number): boolean {
    if (this.off || this.mode !== 'auto') return false;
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

/**
 * Why "Always on" has no plan: the "too slow" text of the plan or the warm-up, with the way out. Keeps /too slow/ for the popup's test. Other causes
 * (a failed chunk) are left as they are. `atMaxDelay`: the delay limit is already the model's maximum, so only Auto is left to advise.
 */
export function alwaysOnCause(note: string, atMaxDelay = false): string {
  const base = note || 'too slow on this device';
  if (!/too slow/.test(base)) return base;
  return `${base} (Session memory is Always on: ${atMaxDelay ? 'set Session memory to Auto' : 'raise the delay limit or set Session memory to Auto'})`;
}

/**
 * Session memory "Always on" plans and gates with RELAXED_MARGIN (rof-plan.ts `planRof` `relaxed`): live playback only (Preload and Export run
 * `offline`), a memory file, and not the dev force flag (allMixer.segmemForce, which has no speed gate at all).
 */
export const relaxedMargin = (mode: SegmemMode, offline: boolean, memoryFile: boolean, force: boolean): boolean => mode === 'on' && !offline && memoryFile && !force;

/** What a remembered speed was measured with: the key part for a memory file ('mem' = memory on, 'nomem' = memory off); '' for a file without memory (the old key, unchanged). */
export const speedMemoryPart = (memoryFile: boolean, memoryOn: boolean): string => (memoryFile ? (memoryOn ? '|mem' : '|nomem') : '');

/**
 * The start of a plan from remembered speeds: the memory-on speed (Always off: the memory-off one) and, in Auto on a memory file, the
 * remembered memory-off speed as the plan gate's second rung. Without that rung a remembered slow memory-on speed would be refused with
 * nowhere to fall to and the next start would measure afresh every time. null: nothing remembered, measure.
 */
export function rememberedStart(lookup: (memoryOn: boolean) => number | null, memoryFile: boolean, mode: SegmemMode): { start: number; off?: () => Promise<number> } | null {
  const start = lookup(mode !== 'off');
  if (start === null) return null;
  const nomem = memoryFile && mode === 'auto' ? lookup(false) : null;
  return nomem === null ? { start } : { start, off: async () => nomem };
}
