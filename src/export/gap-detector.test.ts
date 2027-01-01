import { describe, expect, it } from 'vitest';
import { GapDetector } from './gap-detector';

// Capture timestamps (µs) of consecutive 128-frame AudioData from a 90 s recording with Chrome's default buffer.
/** The page thread was busy: Chrome dropped sound nine times in a row. */
const SKIPS = [31201800, 31206900, 31207100, 31207100, 31319000, 31393600, 31452300, 31516200, 31574900, 31633500, 31692300, 31756300, 31799000, 31804300, 31804400, 31809600, 31814900, 31815000, 31820300];
/** Nothing lost: only the jitter of the capture times. */
const JITTER = [31804300, 31804400, 31809600, 31814900, 31815000, 31820300, 31820400, 31825600, 31825700, 31830900, 31830900, 31831100, 31836200, 31836400, 31841500, 31846900, 31847100, 31852200];
const LAG = 1000; // read this long after capture

const run = (ts: number[], detector = new GapDetector()): number => {
  for (const t of ts) detector.add(t, 128, 48000, t + LAG);
  return detector.lostSeconds;
};

describe('GapDetector', () => {
  it('sums the sound missing between timestamps', () => {
    expect(run(SKIPS)).toBeCloseTo(0.5679, 3);
  });

  it('does not count the jitter of the capture times', () => {
    expect(run(JITTER)).toBe(0);
  });

  it('does not count a gap where the player paused, buffered or sought', () => {
    const d = new GapDetector();
    d.markBreak(31207100 + LAG);
    // the gap at the break is explained; the ones after it, more than 250 ms later, are not
    expect(run(SKIPS, d)).toBeCloseTo(0.5679 - 0.1092 - 0.0719 - 0.056 - 0.0612, 3);
  });
});
