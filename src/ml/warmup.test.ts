import { describe, expect, it } from 'vitest';
import { warmUp, warmUpGated } from './warmup';
import { warmUpCpu, CPU_SETTLE_MS } from './warmup';

describe('warmUp', () => {
  it('excludes skipped runs from p50/p95 and reports them in firstMs', async () => {
    const durations = [500, 100, ...Array.from({ length: 10 }, (_, i) => 10 + i)];
    let clock = 0, k = 0, pending = 0;
    const now = () => clock;
    const step = async () => { pending = durations[k++]; };
    // advance the fake clock when the step finishes: now() after step = start + duration
    const wrapped = async () => { await step(); clock += pending; };
    const r = await warmUp(wrapped, { skip: 2, n: 10 }, now);
    expect(r.firstMs).toBe(600);
    expect(r.p95).toBe(19); // max of the timed set
    expect(r.p90).toBe(18);
    expect(r.p50).toBe(14);
    expect(k).toBe(12);
  });
});

describe('warmUp gate', () => {
  const fake = (durations: number[]) => {
    let clock = 0, k = 0;
    return { now: () => clock, step: async () => { clock += durations[k++]; } };
  };
  const GATE = 212.8;

  it('one outlier among n=20 keeps p90 under the gate', async () => {
    const f = fake([...Array.from({ length: 19 }, () => 190), 400]);
    const r = await warmUp(f.step, { skip: 0, n: 20 }, f.now);
    expect(r.p90).toBe(190);
    expect(r.p90).toBeLessThan(GATE);
  });

  it('sustained slow (15 of 20 over the gate) fails the gate', async () => {
    const f = fake([...Array.from({ length: 5 }, () => 150), ...Array.from({ length: 15 }, () => 230)]);
    const r = await warmUp(f.step, { skip: 0, n: 20 }, f.now);
    expect(r.p90).toBeGreaterThanOrEqual(GATE);
  });

  it('first attempt over the gate, fast second attempt: second wins, no third', async () => {
    let calls = 0;
    const r = await warmUpGated(async (retry) => {
      calls++;
      return retry ? { p50: 150, p90: 180, p95: 190, firstMs: 0 } : { p50: 200, p90: 220, p95: 230, firstMs: 500 };
    }, GATE);
    expect(calls).toBe(2);
    expect(r).toEqual({ p50: 150, p90: 180, p95: 190, firstMs: 500, attempts: 2 });
  });

  it('both attempts slow: still slow, lower p90 reported, exactly two attempts', async () => {
    let calls = 0;
    const r = await warmUpGated(async (retry) => {
      calls++;
      return retry ? { p50: 220, p90: 235, p95: 240, firstMs: 0 } : { p50: 230, p90: 250, p95: 260, firstMs: 500 };
    }, GATE);
    expect(calls).toBe(2);
    expect(r.p90).toBe(235);
    expect(r.p90).toBeGreaterThanOrEqual(GATE);
    expect(r.attempts).toBe(2);
  });

  it('passing first attempt is not retried', async () => {
    let calls = 0;
    const r = await warmUpGated(async () => { calls++; return { p50: 100, p90: 140, p95: 150, firstMs: 300 }; }, GATE);
    expect(calls).toBe(1);
    expect(r.attempts).toBe(1);
  });
});

describe('warmUpCpu', () => {
  const run = async (durations: (i: number) => number) => {
    let t = 0, i = 0;
    const r = await warmUpCpu(async () => { t += durations(i++); }, 100, () => t);
    return { ...r, steps: i };
  };

  it('times 10 steps after the first and ignores one outlier', async () => {
    expect(await run((i) => (i === 3 ? 500 : 80))).toMatchObject({ p90: 80, steps: 11 });
  });

  it('waits for a slow start to settle and judges the last 10 steps', async () => {
    expect(await run((i) => (i < 9 ? 150 : 80))).toMatchObject({ p90: 80, steps: 18 });
  });

  it('gives up after the settle time on a machine that stays over the limit', async () => {
    const r = await run(() => 150);
    expect(r.p90).toBe(150);
    expect(r.steps).toBe(1 + Math.ceil(CPU_SETTLE_MS / 150));
  });

  it('refuses a noisy machine near the limit that never holds 9 of 10 steps', async () => {
    const r = await run((i) => (i % 4 < 2 ? 95 : 110));
    expect(r.p90).toBe(110);
  });

  it('ends at once on a very slow machine', async () => {
    expect(await run(() => 230)).toMatchObject({ p90: 230, steps: 3 }); // 1 thread: over 2× the limit
    expect(await run(() => 5000)).toMatchObject({ p90: 5000, steps: 1 });
  });
});
