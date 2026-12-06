import { describe, expect, it } from 'vitest';
import { SegmemState, segmemKeep, segmemUrl, type SegmemCall } from './segmem';
const SEGMEM_TENSORS = 12; // any layer count works: the state only holds the list
import { serve } from './ml-worker';
import { ML_HEADER_BYTES } from '../worklet/protocol';

class Buf {
  disposed = false;
  constructor(readonly id: number, readonly fedFrom: number | null) {}
  dispose(): void {
    if (this.disposed) throw new Error('double dispose');
    this.disposed = true;
  }
}

/** Session boundary: records what each step got and hands out fresh cache buffers. */
const fake = () => {
  const made: Buf[][] = [];
  const calls: Array<{ keep: number; cache: readonly Buf[] | null; lenX: number }> = [];
  const call: SegmemCall<Buf> = async (x, keep, cache) => {
    calls.push({ keep, cache, lenX: x.length });
    const n = made.length;
    const cs = Array.from({ length: SEGMEM_TENSORS }, (_, i) => new Buf(n * 10 + i, cache ? cache[i].id : null));
    made.push(cs);
    return { masks: new Float32Array(x.length).fill(n), cache: cs };
  };
  return { made, calls, call };
};

describe('segmem cache', () => {
  it('keep = ceil(block / hop), checked against the frames and the 1100 cap', () => {
    expect(segmemKeep(39680, 441)).toBe(90);
    expect(segmemKeep(441, 441)).toBe(1);
    expect(segmemKeep(442, 441)).toBe(2);
    const f = fake();
    expect(new SegmemState(112, 39680, 441, f.call).keep).toBe(90);
    expect(() => new SegmemState(80, 39680, 441, f.call)).toThrow(/keep 90 > frames 80/);
    expect(() => new SegmemState(1050, 39680, 441, f.call)).toThrow(/> 1100/);
  });

  it('first step has no cache, later steps get the previous step output, old buffers are disposed', async () => {
    const f = fake();
    const s = new SegmemState(112, 39680, 441, f.call);
    const x = new Float32Array(8);
    expect(s.warm).toBe(false);
    await s.step(x);
    expect(f.calls[0].cache).toBeNull();
    expect(f.calls[0].keep).toBe(90);
    expect(s.warm).toBe(true);
    const m = await s.step(x);
    expect(m[0]).toBe(1);
    expect(f.calls[1].cache).toBe(f.made[0]); // step 0 output fed to step 1
    expect(f.made[0].every((b) => b.disposed)).toBe(true);
    expect(f.made[1].every((b) => !b.disposed)).toBe(true);
    await s.step(x);
    expect(f.calls[2].cache).toBe(f.made[1]);
    expect(f.made.flat().filter((b) => !b.disposed)).toHaveLength(SEGMEM_TENSORS); // one live set, no leak
  });

  it('reset disposes the held buffers and the next step runs with Lc = 0', async () => {
    const f = fake();
    const s = new SegmemState(112, 39680, 441, f.call);
    await s.step(new Float32Array(1));
    s.reset();
    expect(f.made[0].every((b) => b.disposed)).toBe(true);
    expect(s.warm).toBe(false);
    s.reset(); // idempotent
    await s.step(new Float32Array(1));
    expect(f.calls[1].cache).toBeNull();
  });

  it('a failed step keeps the old cache until reset (the worker resets on an exception)', async () => {
    const f = fake();
    let fail = false;
    const s = new SegmemState<Buf>(112, 39680, 441, (x, k, c, e) => (fail ? Promise.reject(new Error('gpu')) : f.call(x, k, c, e)));
    await s.step(new Float32Array(1));
    fail = true;
    await expect(s.step(new Float32Array(1))).rejects.toThrow('gpu');
    s.reset();
    expect(f.made[0].every((b) => b.disposed)).toBe(true);
  });

  it('flag off (or another model): no cached graph URL, so no cache inputs', () => {
    expect(segmemUrl('duality', null, 'u')).toBeUndefined();
    expect(segmemUrl('duality', '0', 'u')).toBeUndefined();
    expect(segmemUrl('deux', '1', 'u')).toBeUndefined();
    expect(segmemUrl('duality', '1', 'u')).toBe('u');
  });
});

/** The block loop calls engine.reset() on a new epoch (track change), a gap (seek, lost block) and an exception: drive it for real. */
describe('segmem reset through the block loop', () => {
  const block = 8;
  const run = async (sends: Array<[epoch: number, start: number]>, failAt = -1) => {
    const f = fake();
    let n = 0;
    const s = new SegmemState<Buf>(112, 39680, 441, (x, k, c, e) => (n++ === failAt ? Promise.reject(new Error('gpu')) : f.call(x, k, c, e)));
    const engine = { block, resultOffset: 0, reset: () => s.reset(), process: async () => void (await s.step(new Float32Array(1))) };
    const { port1, port2 } = new MessageChannel();
    serve(port1, engine, { stallMs: 0, stallAfterMs: 0 }, null);
    for (const [e, start] of sends) {
      const buf = new ArrayBuffer(ML_HEADER_BYTES + 4 * block * 4);
      new Float64Array(buf, 0, 2).set([e, start]);
      await new Promise<void>((res) => { port2.onmessage = () => res(); port2.postMessage(buf, [buf]); });
      await new Promise((r) => setTimeout(r, 5));
    }
    port1.close(); port2.close();
    return f;
  };

  it('contiguous blocks feed the cache forward', async () => {
    const f = await run([[1, 0], [1, 8], [1, 16]]);
    expect(f.calls.map((c) => c.cache === null)).toEqual([true, false, false]);
  });
  it('seek (start jumps): back to Lc = 0', async () => {
    const f = await run([[1, 0], [1, 8], [1, 1000]]);
    expect(f.calls.map((c) => c.cache === null)).toEqual([true, false, true]);
    expect(f.made[1].every((b) => b.disposed)).toBe(true); // reset by the seek
    expect(f.made[2].every((b) => !b.disposed)).toBe(true); // the new step's own output is live
    expect(f.made[0].every((b) => b.disposed)).toBe(true);
  });
  it('track change / new epoch: back to Lc = 0', async () => {
    const f = await run([[1, 0], [1, 8], [2, 16]]);
    expect(f.calls.map((c) => c.cache === null)).toEqual([true, false, true]);
  });
  it('a failed step resets: the next block starts empty', async () => {
    const f = await run([[1, 0], [1, 8], [1, 16]], 1);
    expect(f.calls.map((c) => c.cache === null)).toEqual([true, true]);
  });
});

/** Delay-plan and model changes never reuse a Run: EngineSelector disposes the host (iframe + worker) and probes a new one (engine-select.test.ts),
 *  and the worker builds every Run in `measure` with its own SegmemState. So the new Run starts cold with keep from its own geometry, and the old one is closed. */
describe('segmem per Run (delay-plan change, model change)', () => {
  it('delay-plan change: the new geometry gets a cold state with its own keep, the closed old one gives its buffers back', async () => {
    const f = fake();
    const a = new SegmemState(112, 39680, 441, f.call); // plan for the old delay
    await a.step(new Float32Array(1));
    await a.step(new Float32Array(1));
    a.reset(); // Run.close()
    expect(f.made[1].every((b) => b.disposed)).toBe(true);
    const b = new SegmemState(200, 79360, 441, f.call); // plan for a longer delay: bigger block
    expect(b.keep).toBe(180);
    expect(b.keep).not.toBe(a.keep);
    expect(b.warm).toBe(false);
    await b.step(new Float32Array(1));
    expect(f.calls[2].cache).toBeNull();
    expect(f.calls[2].keep).toBe(180);
  });
  it('model change: a model without the flag path has no cached graph, and a Duality Run starts cold', async () => {
    expect(segmemUrl('duality', '1', 'u')).toBe('u');
    expect(segmemUrl('deux', '1', 'u')).toBeUndefined();
    const f = fake();
    const s = new SegmemState(112, 39680, 441, f.call);
    await s.step(new Float32Array(1));
    s.reset();
    const t = new SegmemState(112, 39680, 441, f.call);
    await t.step(new Float32Array(1));
    expect(f.calls[1].cache).toBeNull();
  });
});
