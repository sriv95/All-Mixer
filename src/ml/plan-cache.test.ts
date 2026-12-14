import { describe, expect, it } from 'vitest';
import { ML_SAMPLE_RATE } from '../worklet/protocol';
import { SPEED_TTL_MS, lookupSpeed, rememberSpeed, slowerSpeed, speedKey } from './plan-cache';
import { gateMs, planRof, stepMs } from './rof-plan';
import { rememberedStart } from './segmem-ladder';

const key = speedKey({ model: 'kim2', modelVersion: 2, appVersion: '0.3.0', adapter: 'apple metal-3' });

describe('speed cache', () => {
  it('finds what was remembered, until it is old', () => {
    const c = rememberSpeed(undefined, key, 790, 1000);
    expect(lookupSpeed(c, key, 2000)).toBe(790);
    expect(lookupSpeed(c, key, 1000 + SPEED_TTL_MS)).toBeNull();
  });

  it('another GPU, model version or app version is a different key', () => {
    const c = rememberSpeed(undefined, key, 790);
    for (const other of [{ adapter: 'nvidia' }, { modelVersion: 3 }, { appVersion: '0.4.0' }, { model: 'deux' }]) {
      expect(lookupSpeed(c, speedKey({ model: 'kim2', modelVersion: 2, appVersion: '0.3.0', adapter: 'apple metal-3', ...other }))).toBeNull();
    }
  });

  it('ignores junk: no cache, a missing key, a non-positive or non-finite speed, a time in the future', () => {
    expect(lookupSpeed(undefined, key)).toBeNull();
    expect(lookupSpeed({}, key)).toBeNull();
    expect(lookupSpeed({ [key]: { baseMs: 0, at: 1 } }, key, 2)).toBeNull();
    expect(lookupSpeed({ [key]: { baseMs: NaN, at: 1 } }, key, 2)).toBeNull();
    expect(lookupSpeed({ [key]: { baseMs: 800, at: 10 } }, key, 5)).toBeNull();
  });

  it('keeps the newest few entries', () => {
    let c = rememberSpeed(undefined, 'k0', 1, 0);
    for (let i = 1; i <= 10; i++) c = rememberSpeed(c, `k${i}`, 1, i);
    expect(Object.keys(c)).toHaveLength(8);
    expect(c.k0).toBeUndefined();
    expect(c.k10).toBeDefined();
  });

  it('does not change the cache it was given', () => {
    const c = rememberSpeed(undefined, key, 790, 1);
    rememberSpeed(c, 'x', 1, 2);
    expect(Object.keys(c)).toEqual([key]);
  });
});

describe('slowerSpeed', () => {
  it('keeps the speed while the step is within the gate', () => {
    expect(slowerSpeed(700, 900, 1000)).toBeNull();
    expect(slowerSpeed(700, 1000, 1000)).toBeNull();
  });
  it('scales the speed by the overshoot, at least 10 % up', () => {
    expect(slowerSpeed(700, 1050, 1000)).toBeCloseTo(770);
    expect(slowerSpeed(700, 1500, 1000)).toBeCloseTo(1050);
  });
  it('the corrected speed plans a step that fits the gate it overshot (smaller block when the delay is full)', () => {
    const delay = 6 * ML_SAMPLE_RATE;
    const g = planRof(delay, 400)!;
    const slow = stepMs(g.frames, 400) * 1.4; // a step 40 % over the plan
    expect(slow).toBeGreaterThan(gateMs(g));
    const g2 = planRof(delay, slowerSpeed(400, slow, gateMs(g))!)!;
    expect(g2.latency).toBeLessThanOrEqual(delay);
    expect(stepMs(g2.frames, slowerSpeed(400, slow, gateMs(g))!)).toBeLessThanOrEqual(gateMs(g2));
  });
});

describe('rememberedStart (remembered speeds per memory state)', () => {
  const store: Record<string, number> = { mem: 200, nomem: 40 };
  const look = (m: boolean) => store[m ? 'mem' : 'nomem'] ?? null;
  it('Auto: a slow memory-on speed has the remembered memory-off speed as its plan fallback, so no fresh measure', async () => {
    const r = rememberedStart(look, true, 'auto')!;
    expect(r.start).toBe(200);
    expect(await r.off!()).toBe(40);
  });
  it('Always on / Always off / no memory file: no fallback; Always off starts from the memory-off speed', () => {
    expect(rememberedStart(look, true, 'on')).toEqual({ start: 200 });
    expect(rememberedStart(look, true, 'off')).toEqual({ start: 40 });
    expect(rememberedStart(look, false, 'auto')).toEqual({ start: 200 });
  });
  it('nothing remembered under the memory-on key: measure (a slow |nomem alone never plans a memory-on run)', () => {
    expect(rememberedStart((m) => (m ? null : 40), true, 'auto')).toBeNull();
    expect(rememberedStart(look, true, 'auto')!.off).toBeDefined();
    expect(rememberedStart((m) => (m ? 200 : null), true, 'auto')).toEqual({ start: 200 });
  });
});
