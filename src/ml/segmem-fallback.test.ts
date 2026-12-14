// Drives the actions of docs/formal-verification/segmem-fallback/segmem-fallback.qnt through the real ladder, gate and SegmemState.
import { describe, expect, it } from 'vitest';
import { SegmemState, type SegmemCall } from './segmem';
const SEGMEM_TENSORS = 12; // any layer count works: the state only holds the list
import { LATE_OFF_AT, LateGate, planWithLadder, runLadder } from './segmem-ladder';
import { HOP, planRof } from './rof-plan';
import { ML_SAMPLE_RATE } from '../worklet/protocol';

class Buf {
  disposed = false;
  dispose(): void {
    this.disposed = true;
  }
}
const mk = () => {
  const calls: Array<{ keep: number; cache: readonly Buf[] | null }> = [];
  const held: Buf[][] = [];
  const call: SegmemCall<Buf> = async (x, keep, cache) => {
    calls.push({ keep, cache });
    const cs = Array.from({ length: SEGMEM_TENSORS }, () => new Buf());
    held.push(cs);
    return { masks: new Float32Array(x.length), cache: cs };
  };
  return { calls, held, state: new SegmemState<Buf>(100, 2048, 512, call) };
};
const x = new Float32Array(4);
/** The warm-up of each rung: records the calls, answers from the device facts. */
const device = (onOk: boolean, offOk: boolean) => {
  const rungs: boolean[] = [];
  return { rungs, warm: async (mem: boolean) => (rungs.push(mem), mem ? onOk : offOk) };
};

describe('segmem ladder (warmDone)', () => {
  it('memory-on passes: play with memory, no memory-off warm-up', async () => {
    const d = device(true, true);
    expect(await runLadder(true, true, d.warm)).toBe('on');
    expect(d.rungs).toEqual([true]);
  });
  it('memory-on fails, memory-off passes: play without memory', async () => {
    const d = device(false, true);
    expect(await runLadder(true, true, d.warm)).toBe('off');
    expect(d.rungs).toEqual([true, false]);
  });
  it('too slow only when memory-off fails too', async () => {
    const d = device(false, false);
    expect(await runLadder(true, true, d.warm)).toBe('slow');
    expect(d.rungs).toEqual([true, false]);
    for (const [on, off] of [[true, true], [false, true], [true, false]] as const) expect(await runLadder(true, true, device(on, off).warm)).not.toBe('slow');
  });
  it('a file without memory, or memory forced off: only the memory-off rung (today\'s path)', async () => {
    for (const [file, allowed] of [[false, true], [true, false]] as const) {
      const d = device(true, true);
      expect(await runLadder(file, allowed, d.warm)).toBe('off');
      expect(d.rungs).toEqual([false]);
    }
    expect(await runLadder(false, true, device(true, false).warm)).toBe('slow');
  });
  it('delay or model change while a warm-up is in flight (staleDone): the result is discarded, whatever it says', async () => {
    for (const ok of [true, false]) {
      let cur = true;
      const mode = await runLadder(true, true, async () => ((cur = false), ok), () => cur); // plan replaced during the warm-up
      expect(mode).toBe('stale');
    }
    let cur = true;
    expect(await runLadder(true, true, async (m) => ((cur = !m), false), () => cur)).toBe('stale'); // replaced during the memory-off warm-up
  });
  it('a new Run starts a fresh ladder from memory on (buildPlan delayChange / modelChange)', async () => {
    const a = device(false, true);
    await runLadder(true, true, a.warm);
    const b = device(true, true);
    await runLadder(true, true, b.warm);
    expect(b.rungs[0]).toBe(true);
  });
});

describe('segmem switch-off (lateStep, windowExpire)', () => {
  it(`the ${LATE_OFF_AT}nd late step within 10 s switches off, once`, () => {
    const g = new LateGate();
    expect(g.late(0)).toBe(false);
    expect(g.late(9_000)).toBe(true);
    expect(g.switchedOff).toBe(true);
    expect(g.late(9_500)).toBe(false);
  });
  it('late steps more than 10 s apart do not switch off (window expired)', () => {
    const g = new LateGate();
    expect(g.late(0)).toBe(false);
    expect(g.late(10_001)).toBe(false);
    expect(g.late(11_000)).toBe(true);
  });
  it('fires before the worklet bypass (3 misses in 10 s)', () => {
    const g = new LateGate();
    const fired = [1000, 2000, 3000].map((t) => g.late(t));
    expect(fired).toEqual([false, true, false]);
  });
  it('switching off drops the cache, keeps 0, and never turns back on (seek, track change, more steps)', async () => {
    const { state, calls } = mk();
    await state.step(x);
    await state.step(x);
    expect(calls[1].keep).toBeGreaterThan(0);
    expect(calls[1].cache).not.toBeNull();
    state.setMemoryOff();
    expect(state.warm).toBe(false);
    expect(state.memory).toBe(false);
    await state.step(x);
    expect(calls[2]).toEqual({ keep: 0, cache: null });
    state.reset(); // seek
    await state.step(x);
    state.reset(); // track change, plan kept
    await state.step(x);
    expect(state.memory).toBe(false);
    expect(calls.slice(2).every((c) => c.keep === 0 && c.cache === null)).toBe(true);
    expect(state.warm).toBe(false); // memory off = empty cache
  });
});

describe('segmem resets (seek, trackChangeKeep)', () => {
  it('seek with memory on: cache cleared, memory stays on', async () => {
    const { state, calls } = mk();
    await state.step(x);
    await state.step(x);
    state.reset();
    expect(state.warm).toBe(false);
    expect(state.memory).toBe(true);
    await state.step(x);
    expect(calls[2].cache).toBeNull();
    expect(calls[2].keep).toBeGreaterThan(0);
    await state.step(x);
    expect(calls[3].cache).not.toBeNull(); // fills again
  });
  it('a switch-off during a seek leaves memory off', async () => {
    const { state, calls } = mk();
    await state.step(x);
    state.reset(); // seek
    state.setMemoryOff(); // late steps right after
    state.reset(); // second seek: still off
    await state.step(x);
    expect(calls[1]).toEqual({ keep: 0, cache: null });
  });
  it('memory off output path matches the empty (shipped) mode: keep 0, no cache, new cache disposed', async () => {
    const off = mk();
    off.state.setMemoryOff();
    await off.state.step(x);
    expect(off.calls[0]).toEqual({ keep: 0, cache: null });
    expect(off.held[0].every((b) => b.disposed)).toBe(true);
  });
});

describe('segmem plan gate follows the ladder (tooSlowOnlyIfOffFails)', () => {
  // Duality memory file at a 3 s delay: base step 760 ms with memory on is refused by planRof, 688 ms with memory off plans.
  const plan = (b: number) => planRof(3 * ML_SAMPLE_RATE, b, [], HOP);
  it('the fixture: memory-on base refused, memory-off base plans', () => {
    expect(plan(760)).toBeNull();
    expect(plan(688)).not.toBeNull();
  });
  it('memory-on base refused: plans from the memory-off base, only the memory-off rung left', async () => {
    const r = await planWithLadder(true, true, 760, async () => 688, plan);
    expect(r.g).not.toBeNull();
    expect(r).toMatchObject({ baseMs: 688, memoryAllowed: false, onRefused: true });
  });
  it('too slow only when the memory-off base is refused too', async () => {
    const r = await planWithLadder(true, true, 900, async () => 880, plan);
    expect(r.g).toBeNull();
  });
  it('memory-on base plans, or a file without memory: no memory-off measurement', async () => {
    const off = async (): Promise<number> => {
      throw new Error('must not measure');
    };
    expect((await planWithLadder(true, true, 600, off, plan)).memoryAllowed).toBe(true);
    expect((await planWithLadder(false, true, 760, off, plan)).g).toBeNull();
    expect((await planWithLadder(true, false, 760, off, plan)).g).toBeNull();
  });
});

describe('segmem mode change (modeChange, onNeverOff, offNeverMem)', () => {
  it('a mode change is a fresh ladder with the new mode: the same device facts end differently', async () => {
    const results: string[] = [];
    for (const mode of ['auto', 'on', 'off', 'auto'] as const) {
      const d = device(false, true); // memory-on fails, memory-off passes
      results.push(`${mode}:${await runLadder(true, true, d.warm, () => true, mode)}:${d.rungs.join('/')}`);
    }
    // Always on: too slow, no memory-off rung. Always off: only the memory-off rung. Back to Auto: the full ladder again.
    expect(results).toEqual(['auto:off:true/false', 'on:slow:true', 'off:off:false', 'auto:off:true/false']);
  });
  it('Always on, a memory file: never off, whatever the device says, at the start or after late steps', async () => {
    for (const [on, off] of [[true, true], [false, true], [true, false], [false, false]] as const) expect(await runLadder(true, true, device(on, off).warm, () => true, 'on')).not.toBe('off');
    const g = new LateGate(undefined, undefined, 'on');
    expect([0, 1000, 2000, 3000].map((t) => g.late(t))).toEqual([false, false, false, false]);
    expect(g.switchedOff).toBe(false);
  });
  it('Always off and a file without memory: the memory-on warm-up never runs', async () => {
    for (const [file, mode] of [[true, 'off'], [false, 'on'], [false, 'off'], [false, 'auto']] as const) {
      const d = device(true, true);
      await runLadder(file, true, d.warm, () => true, mode);
      expect(d.rungs).toEqual([false]);
    }
  });
});
