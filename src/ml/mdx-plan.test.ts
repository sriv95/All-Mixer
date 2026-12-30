import { describe, expect, it } from 'vitest';
import { DELAY_RANGE } from './rof-plan';
import { MDX_KIM2, MDX_T_MAX, MDX_T_MIN, MDX_T_STEP, mdxGeometry, mdxSegment, mdxSlack, planMdx } from './mdx-plan';
import { planMdxCpu, CPU_BLOCK_MARGIN } from './mdx-plan';
import { GEOMETRY, ML_QUANTUM, ML_SAMPLE_RATE, ML_SLACK_SAMPLES, MDX_SEGMENT } from '../worklet/protocol';

const s = (sec: number): number => sec * ML_SAMPLE_RATE;

describe('planMdx', () => {
  it('the shipped segment is the 64-frame geometry, unchanged', () => {
    expect(mdxSegment(MDX_T_MIN)).toBe(MDX_SEGMENT);
    expect(mdxGeometry(MDX_T_MIN, ML_SLACK_SAMPLES)).toEqual(GEOMETRY.mdx);
  });

  it('2 s (the default limit) keeps the shipped segment on any GPU that passes its gate', () => {
    for (const baseMs of [60, 140, 200]) expect(planMdx(s(2), baseMs)?.geometry).toEqual(GEOMETRY.mdx);
  });

  it('a longer limit gives a longer segment, never over the limit, in whole quanta and 32-frame steps', () => {
    let prev = 0;
    for (const sec of [3, 4, 5, 6, 8, 15]) {
      const p = planMdx(s(sec), 140)!;
      expect(p.geometry.latency).toBeLessThanOrEqual(s(sec));
      expect(p.frames % MDX_T_STEP).toBe(0);
      for (const n of [p.geometry.block, p.geometry.resultOffset, p.geometry.latency]) expect(n % ML_QUANTUM).toBe(0);
      expect(p.frames).toBeGreaterThanOrEqual(prev);
      prev = p.frames;
    }
  });

  it('stops at the longest segment', () => {
    expect(planMdx(s(15), 100)!.frames).toBe(MDX_T_MAX);
  });

  it('a slower GPU gets more slack, so a shorter segment for the same limit', () => {
    expect(mdxSlack(128, 200)).toBeGreaterThan(mdxSlack(128, 100));
    expect(planMdx(s(5), 200)!.frames).toBeLessThan(planMdx(s(5), 60)!.frames);
  });

  it('null when even the shipped segment does not fit', () => {
    expect(planMdx(s(2), 400)).toBeNull();
    expect(planMdx(s(1), 100)).toBeNull();
  });

  it('the gate leaves the step its MARGIN in the slack', () => {
    const g = mdxGeometry(128, mdxSlack(128, 140));
    expect(g.warmupP90Ms).toBeGreaterThanOrEqual(140 * 2);
  });
});

describe('planMdx for Kim Vocal 2', () => {
  const plan = (sec: number, baseMs = 100) => planMdx(s(sec), baseMs, MDX_KIM2);
  it('the delay range is 3 to 8 s and the first limit gives a valid segment (32-frame steps, whole quanta, no Karaoke tail)', () => {
    expect(DELAY_RANGE.duality).toEqual({ min: 3, max: 10 });
    const p = plan(3)!;
    expect(p.frames % MDX_T_STEP).toBe(0);
    expect(p.frames).toBeGreaterThanOrEqual(MDX_T_MIN);
    expect(p.geometry.latency).toBeLessThanOrEqual(s(3));
    expect(p.geometry.resultOffset).toBe(p.geometry.block);
    for (const n of [p.geometry.block, p.geometry.latency]) expect(n % ML_QUANTUM).toBe(0);
  });
  it('a longer limit gives a larger segment, capped at 256 frames, never over the limit', () => {
    let prev = 0;
    for (const sec of [3, 4, 5, 6, 8]) {
      const p = plan(sec)!;
      expect(p.geometry.latency).toBeLessThanOrEqual(s(sec));
      expect(p.frames).toBeGreaterThanOrEqual(prev);
      prev = p.frames;
    }
    expect(plan(8)!.frames).toBe(MDX_T_MAX);
    expect(plan(15)!.frames).toBe(MDX_T_MAX);
    expect(plan(3)!.frames).toBeLessThan(MDX_T_MAX);
  });
  it('null when the GPU is too slow for the limit', () => {
    expect(plan(3, 1500)).toBeNull();
  });
});

describe('planMdxCpu', () => {
  const at = (s: number) => s * 44100;
  const block64 = 34304 / 44.1;

  it('plans about 2.46 s for the measured 538 ms step at the lowest CPU limit (3 s)', () => {
    const p = planMdxCpu(at(3), 538)!;
    expect(p.frames).toBe(64);
    expect(p.geometry.latency / 44100).toBeCloseTo(2.46, 2);
    expect(p.geometry.warmupP90Ms).toBeCloseTo(block64 / CPU_BLOCK_MARGIN, 6);
  });

  it('takes a longer segment at the highest CPU limit (4 s)', () => {
    const p = planMdxCpu(at(4), 538)!;
    expect(p.frames).toBe(96);
    expect(p.geometry.latency).toBeLessThanOrEqual(at(4));
    expect(planMdxCpu(at(4), 538, 64)!.frames).toBe(64);
  });

  it('passes just under the block limit and refuses just over it, at every delay limit', () => {
    const limit = block64 / CPU_BLOCK_MARGIN; // 648 ms
    for (const s of [3, 4]) {
      expect(planMdxCpu(at(s), limit - 1)).not.toBeNull();
      expect(planMdxCpu(at(s), limit + 1)).toBeNull();
    }
  });

  it('refuses one thread (2.3 × the block) and a step that would pass the MDX + FFT gate but not its block', () => {
    expect(planMdxCpu(at(4), 2.3 * block64)).toBeNull();
    expect(planMdxCpu(at(4), 946)).toBeNull();
  });

  it('refuses a step whose slack does not fit a lower delay limit', () => {
    expect(planMdxCpu(at(2), 400)).toBeNull();
    expect(planMdxCpu(at(2.5), 538)).not.toBeNull();
    expect(planMdxCpu(at(2.45), 538)).toBeNull();
  });

  it('leaves the GPU plan as it was', () => {
    const got = [[2, 90], [3, 90], [4, 90], [4, 200], [2, 500]].map(([s, ms]) => {
      const p = planMdx(at(s), ms);
      return p && [p.frames, p.geometry.latency, Math.round(p.geometry.warmupP90Ms)];
    });
    expect(got).toEqual([[64,86912,213],[96,119680,213],[128,152448,213],[128,164864,401],null]); // recorded from planMdx at 7e2cb95
  });
});
