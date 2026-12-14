// Session memory "Always on": relaxed plan and warm-up gate (rof-plan.ts RELAXED_MARGIN), Auto unchanged.
import { describe, expect, it } from 'vitest';
import { ML_SAMPLE_RATE } from '../worklet/protocol';
import { slowerSpeed } from './plan-cache';
import { MARGIN, OVERLAP, RELAXED_MARGIN, framesFor, gateMs, planRof, stepMs, type RofGeometry } from './rof-plan';

const SPM = ML_SAMPLE_RATE / 1000;
const delaySamples = (s: number): number => s * ML_SAMPLE_RATE;
const plan = (delayS: number, baseMs: number, relaxed: boolean): RofGeometry | null => planRof(delaySamples(delayS), baseMs, [], undefined, false, true, relaxed);
/** The largest base step (ms) the normal margin still plans for. */
const edgeBase = (delayS: number): number => {
  let lo = 100, hi = 20000;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (plan(delayS, mid, false)) lo = mid; else hi = mid;
  }
  return lo;
};
// Measured on a quiet M1, High quality: warm-up p95, gate with MARGIN, real deadline (slack), ms.
const ROWS = [
  { delayS: 5, p95: 1925, gate: 1759, slack: 2287 },
  { delayS: 7, p95: 2901, gate: 2494, slack: 3242 },
  { delayS: 10, p95: 4167, gate: 3713, slack: 4827 },
];

describe('relaxed warm-up gate on the measured rows', () => {
  for (const r of ROWS) {
    it(`${r.delayS} s: refused by MARGIN, accepted by RELAXED_MARGIN, same slack`, () => {
      const g: RofGeometry = { hop: 441, frames: 1, chunk: 0, block: 0, overlap: 0, extra: 0, latency: 0, slack: Math.round(r.slack * SPM) };
      expect(gateMs(g)).toBeCloseTo(r.gate, 0);
      expect(r.p95).toBeGreaterThan(gateMs(g));
      const rel = { ...g, gateMargin: RELAXED_MARGIN };
      expect(gateMs(rel)).toBeCloseTo(r.slack / RELAXED_MARGIN, 0);
      expect(r.p95).toBeLessThanOrEqual(gateMs(rel));
      expect(rel.slack).toBe(g.slack);
    });
  }
});

describe('planRof relaxed', () => {
  it('is exactly the normal plan where the normal margin plans (only the gate differs)', () => {
    for (const d of [3, 5, 7, 10]) {
      for (const base of [300, 700, 1200]) {
        const n = plan(d, base, false);
        const r = plan(d, base, true);
        if (!n) continue;
        expect(r).toEqual({ ...n, gateMargin: RELAXED_MARGIN });
        expect(n.gateMargin).toBeUndefined();
        expect(gateMs(n)).toBeCloseTo(n.slack / SPM / MARGIN, 9);
        expect(gateMs(r!)).toBeCloseTo(n.slack / SPM / RELAXED_MARGIN, 9);
      }
    }
  });
  for (const d of [5, 7, 10]) {
    it(`${d} s: plans past the normal limit, keeps the delay and the block limits, and a remembered correction still plans`, () => {
      const base = edgeBase(d) * 1.08;
      expect(plan(d, base, false)).toBeNull();
      const g = plan(d, base, true)!;
      expect(g).not.toBeNull();
      expect(g.latency).toBeLessThanOrEqual(delaySamples(d));
      expect(g.slack).toBeLessThanOrEqual(g.block);
      expect(g.frames).toBe(framesFor(g.block, OVERLAP));
      const step = stepMs(g.frames, base);
      expect(step).toBeLessThanOrEqual(gateMs(g)); // the predicted step passes the gate
      // A warm-up at the gate is accepted; the speed it implies still plans (no refusal at the next start).
      const next = base * (gateMs(g) / step);
      expect(plan(d, next, true)).not.toBeNull();
    });
  }
  it('gives up when even RELAXED_MARGIN does not fit', () => {
    expect(plan(5, edgeBase(5) * 1.6, true)).toBeNull();
  });
});

describe('late step decision (slowerSpeed with the plan gate)', () => {
  it('a step between slack/1.3 and slack/1.1 is late in Auto and not in Always on', () => {
    const base = edgeBase(7) * 0.9;
    const auto = plan(7, base, false)!;
    const on = plan(7, base, true)!;
    expect(on.slack).toBe(auto.slack);
    const step = (auto.slack / SPM) * 0.5 * (1 / MARGIN + 1 / RELAXED_MARGIN);
    expect(slowerSpeed(base, step, gateMs(auto))).not.toBeNull();
    expect(slowerSpeed(base, step, gateMs(on))).toBeNull();
    expect(slowerSpeed(base, (auto.slack / SPM) / RELAXED_MARGIN * 1.01, gateMs(on))).not.toBeNull();
  });
});
