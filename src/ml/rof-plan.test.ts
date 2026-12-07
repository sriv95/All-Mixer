import { describe, expect, it } from 'vitest';
import { ML_BLOCK, ML_QUANTUM, ML_RESULT_OFFSET, ML_SAMPLE_RATE, ROF_BLOCK, ROF_CHUNK, ROF_LATENCY_SAMPLES, ROF_OVERLAP } from '../worklet/protocol';
import { BASE_FRAMES, DRUM_STAGE, HOP, MARGIN, MAX_FRAMES, OVERLAP, drumRuns, gateMs, makeGeometry, planMdxDrums, planRof, poolFor, stagesLag, stepMs } from './rof-plan';
import { SC_LAG, SC_STRIDE } from './scnet';
import { SEGMEM_MAX_FRAMES } from './segmem';

const S = ML_SAMPLE_RATE;

describe('makeGeometry', () => {
  it('reproduces the 2 s geometry of protocol.ts', () => {
    const g = makeGeometry(ROF_BLOCK, ROF_OVERLAP, 39040);
    expect(g).toMatchObject({ frames: BASE_FRAMES, chunk: ROF_CHUNK, latency: ROF_LATENCY_SAMPLES });
  });
  it('chunk = (frames − 1) hops and holds at least 439 samples of context', () => {
    for (const [b, r] of [[22016, 8832], [100096, 20096], [300032, 66048]]) {
      const g = makeGeometry(b, r, 0);
      expect(g.chunk).toBe((g.frames - 1) * HOP);
      expect(g.chunk - g.block - g.overlap).toBeGreaterThanOrEqual(439);
      expect(g.chunk - g.block - g.overlap).toBeLessThan(439 + HOP);
    }
  });
});

describe('stepMs', () => {
  it('is the measured step at the base length and grows faster than linearly past 400 frames', () => {
    expect(stepMs(BASE_FRAMES, 700)).toBe(700);
    expect(stepMs(224, 700)).toBeCloseTo(1400, 0);
    expect(stepMs(896, 700)).toBeGreaterThan(8 * 700 * 1.2);
  });
});

describe('planRof', () => {
  const M1 = 717; // Kim FT, measured at 112 frames
  it('3 s (the High quality minimum) on an M1-class GPU: a block of about a second, never over the budget', () => {
    const g = planRof(3 * S, M1)!;
    expect(g).not.toBeNull();
    expect(g.latency).toBeLessThanOrEqual(3 * S);
    expect(g.overlap).toBe(OVERLAP);
    expect(g.block).toBeGreaterThanOrEqual(0.5 * S);
    expect(g.frames).toBeLessThan(170);
  });
  it('every plan stays inside its budget, is on the quantum grid and keeps up (step ≤ block)', () => {
    for (const base of [150, 400, 717]) {
      for (let s = 2; s <= 15; s++) {
        const g = planRof(s * S, base);
        if (!g) continue;
        expect(g.latency).toBeLessThanOrEqual(s * S);
        for (const v of [g.block, g.overlap, g.slack, g.latency]) expect(v % ML_QUANTUM).toBe(0);
        expect(g.frames).toBeLessThanOrEqual(MAX_FRAMES);
        expect(g.slack).toBeLessThanOrEqual(g.block);
        expect(gateMs(g) * MARGIN * (S / 1000)).toBeCloseTo(g.slack, 5);
      }
    }
  });
  it('a longer budget gives a longer block and chunk, and with a slow GPU it stops at what the GPU can keep up with', () => {
    let prev = 0;
    for (let s = 3; s <= 15; s++) {
      const g = planRof(s * S, 400)!;
      expect(g.block).toBeGreaterThanOrEqual(prev); // flat once the chunk is at MAX_FRAMES
      prev = g.block;
    }
    expect(planRof(15 * S, 400)!.frames).toBeGreaterThan(planRof(3 * S, 400)!.frames * 2);
    expect(planRof(15 * S, 700)!.latency).toBeLessThan(14 * S); // throughput-bound: more delay budget does not make the block longer
  });
  it('a faster GPU gets a longer block for the same budget', () => {
    expect(planRof(3 * S, 200)!.block).toBeGreaterThan(planRof(3 * S, 700)!.block);
  });
  it('null when the GPU cannot keep up at any block length of that budget', () => {
    expect(planRof(2 * S, 1000)).toBeNull(); // step is longer than the audio it covers
    expect(planRof(15 * S, 2000)).toBeNull();
  });
});

describe('planRof with another split stage (guitar)', () => {
  const FAST = 200, GUITAR_MS = 120;
  it('the stage shape sets the wait and the number of runs', () => {
    const stage = { stride: 39680, lag: 48512 };
    const g = planRof(10 * S, FAST, [{ ...stage, ms: GUITAR_MS }])!;
    expect(g.extra).toBe(48512);
    expect(g.slack).toBeGreaterThanOrEqual(Math.floor((MARGIN * (stepMs(g.frames, FAST) + drumRuns(g.block, 39680) * GUITAR_MS) * S) / 1000));
    expect(drumRuns(39679, 39680)).toBe(1);
    expect(drumRuns(39680, 39680)).toBe(2);
    expect(planMdxDrums(100, [{ ...stage, ms: GUITAR_MS }])!.resultOffset).toBe(ML_RESULT_OFFSET + 48512);
  });
  it('a stage run that stops the block loop for several blocks needs a bigger buffer pool, never fewer than 4 or more than 16', () => {
    expect(poolFor(800, 778)).toBe(5);
    expect(poolFor(100, 778)).toBe(4);
    expect(poolFor(2400, 778)).toBe(7);
    expect(poolFor(60000, 778)).toBe(16);
  });
});

describe('planRof with the drum stage', () => {
  const FAST = 200, DRUM = 250;
  const drum = (ms: number) => [{ ...DRUM_STAGE, ms }]; // a desktop-class GPU: Kim FT at 112 frames, one SCNet Tran run (an M1 measured 717 and 820)
  it('drums add the wait for the chunk to the delay, and their runs to the step', () => {
    expect(planRof(10 * S, FAST)!.extra).toBe(0);
    const g = planRof(10 * S, FAST, drum(DRUM))!;
    expect(g).not.toBeNull();
    expect(g.extra).toBe(SC_LAG);
    expect(g.latency).toBe(g.block + g.overlap + g.extra + g.slack + ML_QUANTUM);
    expect(g.latency).toBeLessThanOrEqual(10 * S + SC_LAG);
    expect(g.slack).toBeGreaterThanOrEqual(Math.floor((MARGIN * (stepMs(g.frames, FAST) + drumRuns(g.block) * DRUM) * S) / 1000));
    expect(g.slack).toBeLessThanOrEqual(g.block);
    for (const v of [g.block, g.overlap, g.extra, g.slack, g.latency]) expect(v % ML_QUANTUM).toBe(0);
  });
  it('the same budget gives a shorter block with drums', () => {
    expect(planRof(10 * S, FAST, drum(DRUM))!.block).toBeLessThan(planRof(10 * S, FAST)!.block);
  });
  it('the drum wait is on top of the budget, and a GPU that cannot do both in real time never plans (an M1 with the High quality model)', () => {
    const g = planRof(2 * S, FAST, drum(DRUM))!;
    expect(g.latency).toBe(g.block + g.overlap + g.slack + ML_QUANTUM + SC_LAG);
    expect(planRof(15 * S, 717, drum(820))).toBeNull();
  });
  it('a slower GPU needs a longer budget', () => {
    const need = (base: number, drum: number) => [...Array(14).keys()].map((i) => i + 2).find((s) => planRof(s * S, base, [{ ...DRUM_STAGE, ms: drum }]));
    expect(need(400, 500)).toBeGreaterThan(need(200, 250)!);
  });
  it('a block of more than one stride runs the drum model more than once', () => {
    expect(drumRuns(SC_STRIDE - 1)).toBe(1);
    expect(drumRuns(SC_STRIDE)).toBe(2);
  });
});

describe('planMdxDrums', () => {
  it('takes another MDX model block as the base', () => {
    const base = { block: 36096, resultOffset: 36096 };
    const g = planMdxDrums(150, [{ ...DRUM_STAGE, ms: 820 }], base)!;
    expect(g.block).toBe(base.block);
    expect(g.resultOffset).toBe(base.resultOffset + SC_LAG);
  });
  it('keeps the MDX block and adds the drum wait; the slack covers a step with a drum run', () => {
    const g = planMdxDrums(143, [{ ...DRUM_STAGE, ms: 820 }])!; // MDX block step and one SCNet Tran run, measured on an M1
    expect(g).not.toBeNull();
    expect(g.block).toBe(ML_BLOCK);
    expect(g.resultOffset).toBe(ML_RESULT_OFFSET + SC_LAG);
    const slack = g.latency - g.block - g.resultOffset - ML_QUANTUM;
    expect(slack).toBeGreaterThanOrEqual(Math.floor((MARGIN * (143 + 820) * S) / 1000));
    for (const v of [g.block, g.resultOffset, g.latency]) expect(v % ML_QUANTUM).toBe(0);
    expect(g.latency / S).toBeLessThan(8); // an M1: about 6 s in all
  });
  it('null when the load of both models is over the block period', () => {
    expect(planMdxDrums(143, [{ ...DRUM_STAGE, ms: 820 * 3 }])).toBeNull();
    expect(planMdxDrums(700, [{ ...DRUM_STAGE, ms: 820 }])).toBeNull();
  });
});

describe('drums and guitar together', () => {
  const guitar = { stride: 242432, lag: 264448, ms: 2400 };
  const drums = { ...DRUM_STAGE, ms: 400 };
  it('the wait is the longest stage lag; their runs and their load add up', () => {
    expect(stagesLag([drums, guitar])).toBe(264448);
    expect(stagesLag([])).toBe(0);
    const both = planMdxDrums(100, [drums, guitar])!;
    expect(both.resultOffset).toBe(ML_RESULT_OFFSET + 264448);
    const only = planMdxDrums(100, [guitar])!;
    expect(both.latency).toBeGreaterThan(only.latency); // the slack covers the drum run too
    expect(planMdxDrums(100, [{ ...drums, ms: 5000 }, guitar])).toBeNull();
    const g = planRof(10 * S, 200, [{ ...drums, ms: 250 }, { ...guitar, ms: 600 }])!;
    expect(g.extra).toBe(264448);
  });
});

describe('a model with another hop (the all-stems model, 512)', () => {
  it('the chunk is (frames − 1) hops of 512 and holds the context', () => {
    for (const [b, r] of [[22016, 8832], [100096, 20096], [242432, 22016]]) {
      const g = makeGeometry(b, r, 0, 0, 512);
      expect(g.hop).toBe(512);
      expect(g.chunk).toBe((g.frames - 1) * 512);
      expect(g.chunk - g.block - g.overlap).toBeGreaterThanOrEqual(439);
      expect(g.chunk - g.block - g.overlap).toBeLessThan(439 + 512);
    }
    expect(makeGeometry(1, 1, 0).hop).toBe(441);
  });
  it('plans with its own hop: fewer frames for the same block, and the plan stays inside its budget', () => {
    const a = planRof(10 * S, 400)!, b = planRof(10 * S, 400, [], 512)!;
    expect(b.hop).toBe(512);
    expect(b.chunk).toBe((b.frames - 1) * 512);
    expect(b.latency).toBeLessThanOrEqual(10 * S);
    expect(b.frames).toBeLessThanOrEqual(MAX_FRAMES);
    expect(a.hop).toBe(441);
  });
});

describe('planning headroom', () => {
  it('slack is MARGIN x the predicted step, and the gate gives it back', () => {
    const g = planRof(6 * S, 700)!;
    expect(g.slack / (S / 1000)).toBeGreaterThanOrEqual(MARGIN * stepMs(g.frames, 700));
    expect(gateMs(g)).toBeCloseTo(g.slack / (S / 1000) / MARGIN, 6);
  });
  it('a bigger margin takes a smaller block, not a longer delay', () => {
    const tight = planRof(6 * S, 400)!, slower = planRof(6 * S, 400 * 1.2)!;
    expect(slower.block).toBeLessThan(tight.block);
    expect(slower.latency).toBeLessThanOrEqual(6 * S);
  });
});

describe('planRof skipSpeedGate (dev override allMixer.segmemForce)', () => {
  const slow = 1058; // deux-mem on an M1: step ~0.94 of the audio it covers, so the speed gate refuses every delay
  it('flag absent: same plan as before (refused for a slow base, unchanged for a fast one)', () => {
    expect(planRof(9 * S, slow)).toBeNull();
    expect(planRof(9 * S, slow, [], HOP, false)).toBeNull();
    expect(planRof(3 * S, 717, [], HOP, true)).toEqual(planRof(3 * S, 717));
  });
  it('flag on: a slow base plans, only the speed limit is dropped (delay still holds, slack above the block)', () => {
    const g = planRof(9 * S, slow, [], HOP, true)!;
    expect(g).not.toBeNull();
    expect(g.latency).toBeLessThanOrEqual(9 * S);
    expect(g.slack).toBeGreaterThan(g.block);
  });
});

describe('planRof memory cap (memory files: cache + frames <= SEGMEM_MAX_FRAMES, the graph export limit)', () => {
  // keep = ceil(block / hop) frames of cache (segmemKeep); every memory model shares the export limit (spike/segmem/export_segmem.py MAX_T).
  const models = [{ id: 'duality-mem', hop: 441 }, { id: 'deux-mem', hop: 441 }, { id: 'sw-mem', hop: 512 }];
  it.each(models)('$id: a fast GPU at 10 s keeps cache + frames within the limit', ({ hop }) => {
    for (const base of [100, 150, 200, 400, 700]) {
      for (const delay of [3, 5, 8, 10]) {
        const g = planRof(delay * S, base, [], hop, false, true);
        if (g) expect(Math.ceil(g.block / hop) + g.frames).toBeLessThanOrEqual(SEGMEM_MAX_FRAMES);
      }
    }
    const fast = planRof(10 * S, 150, [], hop, false, true)!;
    expect(fast).not.toBeNull();
    expect(Math.ceil(fast.block / hop) + fast.frames).toBeLessThanOrEqual(SEGMEM_MAX_FRAMES);
  });
  it.each(models)('$id: plans that already fit are unchanged, and a file without memory keeps the long chunk', ({ hop }) => {
    expect(planRof(3 * S, 717, [], hop, false, true)).toEqual(planRof(3 * S, 717, [], hop));
    expect(planRof(10 * S, 150, [], hop)!.frames).toBeGreaterThan(SEGMEM_MAX_FRAMES / 2); // 819 frames at 441: the long chunk stays for a file without memory
  });
});
