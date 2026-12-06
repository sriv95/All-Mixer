// Segment memory for every model that can have a memory file (Duality, deux, sw): detection, reset, memory-off feeds, ladder steps.
import { describe, expect, it } from 'vitest';
import { SegmemState, segmemInNames, segmemOutNames, segmemLayout, segmemKeepFeed, segmemModel, hasMemoryInputs, type SegmemCall } from './segmem';
import { runLadder } from './segmem-ladder';
import { RoformerStream, DEFAULT_ROF_GEOMETRY, SW_BASE_GEOMETRY, type RoformerMeta } from './roformer';

class Buf {
  disposed = false;
  dispose(): void {
    this.disposed = true;
  }
}
/** The three models: geometry, stems in a mask row. */
const MODELS = [
  { id: 'duality', g: DEFAULT_ROF_GEOMETRY, stems: 1, layers: 6 },
  { id: 'deux', g: DEFAULT_ROF_GEOMETRY, stems: 1, layers: 12 },
  { id: 'sw', g: SW_BASE_GEOMETRY, stems: 6, layers: 12 },
] as const;
const feeds = (layers = 12) => {
  const calls: Array<{ keep: number; cache: readonly Buf[] | null }> = [];
  const call: SegmemCall<Buf> = async (x, keep, cache) => {
    calls.push({ keep, cache });
    return { masks: new Float32Array(x.length), cache: Array.from({ length: 2 * layers }, () => new Buf()) };
  };
  return { calls, call };
};
const inputs = (memory: boolean, layers: number) => ['x', ...(memory ? ['keep', ...segmemInNames(layers)] : [])];

describe.each(MODELS)('segmem $id', ({ id, g, stems, layers }) => {
  it('memory is detected from cache_k_0, not from the model id', () => {
    expect(segmemModel(id)).toBe(true);
    expect(hasMemoryInputs(inputs(true, layers))).toBe(true);
    expect(hasMemoryInputs(inputs(false, layers))).toBe(false); // the old file: today's path, untouched
  });

  it('layers, names and empty shape come from the session, not from constants', () => {
    const meta = (bands: number | string, keep: Array<number | string>) => [{ name: 'keep', isTensor: true, shape: keep }, { name: 'cache_k_0', isTensor: true, shape: [bands, 'cache', 512] }];
    const lay = segmemLayout(id, inputs(true, layers), meta(id === 'sw' ? 62 : 60, ['keepn']));
    expect(lay.layers).toBe(layers);
    expect(lay.inNames).toHaveLength(2 * layers);
    expect(lay.inNames[layers]).toBe('cache_v_0');
    expect(lay.outNames).toEqual(segmemOutNames(layers));
    expect(lay.outNames[2 * layers - 1]).toBe(`cache_v_out_${layers - 1}`);
    expect(lay.emptyShape).toEqual([id === 'sw' ? 62 : 60, 0, 512]);
    expect(lay.keep2).toBe(true);
    // metadata missing: per-model bands
    expect(segmemLayout(id, inputs(true, layers)).emptyShape).toEqual([id === 'sw' ? 62 : 60, 0, 512]);
    expect(segmemLayout(id, inputs(true, layers), meta('b', [1])).emptyShape[0]).toBe(id === 'sw' ? 62 : 60);
    // Duality shipped file: keep fixed [1]
    expect(segmemLayout(id, inputs(true, layers), meta(60, [1])).keep2).toBe(false);
  });

  it('keep, cache and reset follow the geometry; a track or segment change drops the cache', async () => {
    const f = feeds();
    const s = new SegmemState<Buf>(g.frames, g.block, g.hop, f.call);
    expect(s.keep).toBe(Math.ceil(g.block / g.hop));
    const x = new Float32Array(4);
    await s.step(x);
    await s.step(x);
    expect(f.calls.map((c) => [c.keep, c.cache !== null])).toEqual([[s.keep, false], [s.keep, true]]);
    s.reset();
    expect(s.warm).toBe(false);
    await s.step(x);
    expect(f.calls[2]).toEqual({ keep: s.keep, cache: null });
  });

  it('memory off feeds keep 0 and no cache (the worker feeds an empty one), memory stays off after reset', async () => {
    const f = feeds();
    const s = new SegmemState<Buf>(g.frames, g.block, g.hop, f.call);
    await s.step(new Float32Array(4));
    s.setMemoryOff();
    await s.step(new Float32Array(4));
    s.reset();
    await s.step(new Float32Array(4));
    expect(f.calls.slice(1).map((c) => [c.keep, c.cache])).toEqual([[0, null], [0, null]]);
    expect(s.memory).toBe(false);
  });

  it('ladder: memory file tries on then off then too slow; an old file only the off rung', async () => {
    const run = async (file: boolean, on: boolean, off: boolean) => {
      const rungs: boolean[] = [];
      const mode = await runLadder(file, true, async (m) => (rungs.push(m), m ? on : off));
      return [mode, rungs];
    };
    expect(await run(true, true, false)).toEqual(['on', [true]]);
    expect(await run(true, false, true)).toEqual(['off', [true, false]]);
    expect(await run(true, false, false)).toEqual(['slow', [true, false]]);
    expect(await run(false, true, true)).toEqual(['off', [false]]);
  });

  it('stream: memory-off masks reach the stream unchanged (stems per row)', async () => {
    const meta: RoformerMeta = { nFft: 2048, hop: g.hop, sel: [0, 2, 4], bands: Array(1025).fill(1), ...(stems > 1 ? { stems: Array.from({ length: stems }, (_, i) => `s${i}`) } : {}) };
    const stream = new RoformerStream(meta, g);
    const s = new SegmemState<Buf>(g.frames, g.block, g.hop, async () => ({ masks: new Float32Array(g.frames * stems * stream.x.length / g.frames).fill(1), cache: Array.from({ length: 2 * layers }, () => new Buf()) }), undefined, true);
    const m = await s.step(stream.x);
    expect(m.length).toBe(g.frames * stems * stream.x.length / g.frames);
    expect(s.warm).toBe(false);
  });
});

describe('keep feed', () => {
  it('[n] on a 1-element keep file; [n, end] on a 2-element one (the last n frames of the block)', () => {
    expect(segmemKeepFeed(96, 144, false)).toEqual([96n]);
    expect(segmemKeepFeed(96, 144, true)).toEqual([96n, 144n]);
    expect(segmemKeepFeed(0, 144, true)).toEqual([0n, 144n]);
  });
  it('the state hands the call end = ceil(block / hop), also with a keep override and with memory off', async () => {
    const ends: Array<[number, number]> = [];
    const s = new SegmemState<Buf>(167, 3 * 48000, 1024, async (x, keep, _c, end) => (ends.push([keep, end]), { masks: x, cache: [] }), 96);
    await s.step(new Float32Array(1));
    s.setMemoryOff();
    await s.step(new Float32Array(1));
    expect(ends).toEqual([[96, 141], [0, 141]]);
  });
});

describe('empty cache shape', () => {
  it('uses the metadata of cache_k_0, else the per-model bands', () => {
    const n6 = inputs(true, 6);
    expect(segmemLayout('duality', n6).emptyShape).toEqual([60, 0, 512]);
    expect(segmemLayout('sw', inputs(true, 12), [{ name: 'cache_k_0', isTensor: true, shape: [62, 'cache', 512] }]).emptyShape).toEqual([62, 0, 512]);
    expect(segmemLayout('sw', inputs(true, 12), [{ name: 'cache_k_0', isTensor: true, shape: ['b', 'cache', 512] }]).emptyShape).toEqual([62, 0, 512]);
    expect(segmemLayout('deux', inputs(true, 12)).layers).toBe(12);
  });
});
