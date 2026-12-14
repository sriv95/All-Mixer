// Session memory modes: setting, ladder, late steps, remembered speed key.
import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, normalizeSettings } from '../shared/settings';
import { effectiveSegmemMode, normalizeSegmemMode, segmemModeMatters } from '../shared/segmem-mode';
import { LateGate, alwaysOnCause, relaxedMargin, planWithLadder, runLadder, speedMemoryPart } from './segmem-ladder';
import { lookupSpeed, rememberSpeed, speedKey } from './plan-cache';

const device = (onOk: boolean, offOk: boolean) => {
  const rungs: boolean[] = [];
  return { rungs, warm: async (mem: boolean) => (rungs.push(mem), mem ? onOk : offOk) };
};

describe('segmemMode setting', () => {
  it('defaults to auto; a missing or invalid stored value is auto; valid values stay', () => {
    expect(DEFAULT_SETTINGS.segmemMode).toBe('auto');
    expect(normalizeSettings({}).segmemMode).toBe('auto');
    for (const bad of [undefined, null, 'ON', 'always', 1, {}, '']) expect(normalizeSettings({ segmemMode: bad }).segmemMode).toBe('auto');
    for (const m of ['auto', 'on', 'off'] as const) expect(normalizeSettings({ segmemMode: m }).segmemMode).toBe(m);
    expect(normalizeSegmemMode('nope')).toBe('auto');
  });
  it('only memory models care: mdx always reads as auto, so a mode change on mdx is no change', () => {
    for (const m of ['duality', 'deux', 'sw']) {
      expect(segmemModeMatters(m)).toBe(true);
      expect(effectiveSegmemMode(m, 'on')).toBe('on');
    }
    expect(segmemModeMatters('mdx')).toBe(false);
    expect(effectiveSegmemMode('mdx', 'on')).toBe('auto');
    expect(effectiveSegmemMode('mdx', 'off')).toBe('auto');
  });
});

describe('ladder per mode', () => {
  it('auto is unchanged', async () => {
    expect(await runLadder(true, true, device(true, true).warm, undefined, 'auto')).toBe('on');
    expect(await runLadder(true, true, device(false, true).warm, undefined, 'auto')).toBe('off');
    expect(await runLadder(true, true, device(false, false).warm, undefined, 'auto')).toBe('slow');
  });
  it('always on never yields off: a failed memory-on warm-up is too slow and memory off never runs', async () => {
    for (const offOk of [true, false]) {
      const d = device(false, offOk);
      expect(await runLadder(true, true, d.warm, undefined, 'on')).toBe('slow');
      expect(d.rungs).toEqual([true]);
    }
    expect(await runLadder(true, true, device(true, false).warm, undefined, 'on')).toBe('on');
  });
  it('always on on a file without memory plays as today', async () => {
    expect(await runLadder(false, true, device(false, true).warm, undefined, 'on')).toBe('off');
    expect(await runLadder(false, true, device(false, false).warm, undefined, 'on')).toBe('slow');
  });
  it('always off never runs a memory-on warm-up', async () => {
    const d = device(true, true);
    expect(await runLadder(true, true, d.warm, undefined, 'off')).toBe('off');
    expect(d.rungs).toEqual([false]);
    expect(await runLadder(true, true, device(true, false).warm, undefined, 'off')).toBe('slow');
  });
  it('a plan replaced during the warm-up is stale in every mode', async () => {
    for (const mode of ['auto', 'on', 'off'] as const) expect(await runLadder(true, true, async () => false, () => false, mode)).toBe('stale');
  });
});

describe('plan gate per mode', () => {
  const plan = (b: number) => (b <= 700 ? { b } : null);
  it('auto re-measures with memory off when the memory-on base finds no plan', async () => {
    const r = await planWithLadder(true, true, 760, async () => 600, plan, 'auto');
    expect(r.g).not.toBeNull();
    expect(r.onRefused).toBe(true);
  });
  it('always on never takes the memory-off base: no plan is too slow', async () => {
    let measured = false;
    const r = await planWithLadder(true, true, 760, async () => ((measured = true), 600), plan, 'on');
    expect(r.g).toBeNull();
    expect(measured).toBe(false);
  });
  it('always off never takes the memory-off re-measure either', async () => {
    let measured = false;
    const r = await planWithLadder(true, false, 760, async () => ((measured = true), 600), plan, 'off');
    expect(r.g).toBeNull();
    expect(measured).toBe(false);
  });
});

describe('late steps per mode', () => {
  it('auto switches off at the 2nd late step in 10 s; on and off never do', () => {
    const fire = (m: 'auto' | 'on' | 'off') => {
      const g = new LateGate(undefined, undefined, m);
      return [0, 1000, 2000, 3000].map((t) => g.late(t));
    };
    expect(fire('auto')).toEqual([false, true, false, false]);
    expect(fire('on')).toEqual([false, false, false, false]);
    expect(fire('off')).toEqual([false, false, false, false]);
  });
});

describe('Always on cause text', () => {
  it('at the maximum delay only advises Auto; below it also the delay limit', () => {
    const note = 'too slow for a 10 s delay (a step takes 4000 ms for 2.0 s of audio)';
    expect(alwaysOnCause(note, true)).toBe(`${note} (Session memory is Always on: set Session memory to Auto)`);
    expect(alwaysOnCause(note, true)).not.toMatch(/delay limit/);
    expect(alwaysOnCause(note, false)).toMatch(/raise the delay limit or set Session memory to Auto/);
    expect(alwaysOnCause('', true)).toBe('too slow on this device (Session memory is Always on: set Session memory to Auto)');
  });
  it('relaxes only Always on, live, on a memory file, without the force flag', () => {
    expect(relaxedMargin('on', false, true, false)).toBe(true);
    expect(relaxedMargin('auto', false, true, false)).toBe(false);
    expect(relaxedMargin('off', false, true, false)).toBe(false);
    expect(relaxedMargin('on', true, true, false)).toBe(false); // Preload, Export
    expect(relaxedMargin('on', false, false, false)).toBe(false); // no memory file
    expect(relaxedMargin('on', false, true, true)).toBe(false); // allMixer.segmemForce
  });
  it('keeps "too slow" (the popup tests it) and names the way out', () => {
    for (const note of ['', 'too slow for a 6 s delay (a step takes 900 ms for 2.0 s of audio): try a longer delay limit']) {
      const c = alwaysOnCause(note);
      expect(c).toMatch(/too slow/);
      expect(c).toMatch(/raise the delay limit/);
      expect(c).toMatch(/Session memory to Auto/);
    }
  });
  it('leaves a cause that is not about speed alone', () => {
    expect(alwaysOnCause('chunk of 600 frames failed: out of memory')).toBe('chunk of 600 frames failed: out of memory');
  });
});

describe('remembered speed belongs to its memory state', () => {
  const base = { model: 'duality', modelVersion: 3, appVersion: '1.0.0', adapter: 'gpu' };
  const key = (file: boolean, on: boolean) => speedKey(base) + speedMemoryPart(file, on);
  it('a memory-off speed never plans a memory-on run, nor the reverse', () => {
    expect(key(true, true)).not.toBe(key(true, false));
    let cache = rememberSpeed(undefined, key(true, false), 500);
    expect(lookupSpeed(cache, key(true, true))).toBeNull();
    cache = rememberSpeed(cache, key(true, true), 900);
    expect(lookupSpeed(cache, key(true, false))).toBe(500);
    expect(lookupSpeed(cache, key(true, true))).toBe(900);
  });
  it('an old entry (key without memory state) is not read on a memory file; a file without memory keeps its key', () => {
    const old = rememberSpeed(undefined, speedKey(base), 700);
    expect(lookupSpeed(old, key(true, true))).toBeNull();
    expect(lookupSpeed(old, key(true, false))).toBeNull();
    expect(key(false, true)).toBe(speedKey(base));
    expect(key(false, false)).toBe(speedKey(base));
  });
});
