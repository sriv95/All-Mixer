// Warm-up timing: the first `skip` runs (shader compile, first upload) are timed but excluded from
// the percentiles, so p50/p90/p95 describe the steady state that has to meet the block deadline.
export interface WarmUpResult {
  p50: number;
  p90: number;
  p95: number;
  /** Total time of the skipped runs. */
  firstMs: number;
}

const percentile = (a: readonly number[], p: number): number => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
};

export async function warmUp(
  step: () => Promise<void>,
  { skip, n }: { skip: number; n: number },
  now: () => number = () => performance.now(),
): Promise<WarmUpResult> {
  let firstMs = 0;
  for (let i = 0; i < skip; i++) {
    const t = now();
    await step();
    firstMs += now() - t;
  }
  const times: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = now();
    await step();
    times.push(now() - t);
  }
  return { p50: percentile(times, 0.5), p90: percentile(times, 0.9), p95: percentile(times, 0.95), firstMs };
}

/** Pure retry decision: a first attempt at or over the gate gets exactly one more try; the result with the
 * lower p90 wins and carries both attempts' skipped time in `firstMs`. */
const pickAttempt = (first: WarmUpResult, second: WarmUpResult): WarmUpResult => {
  const best = second.p90 < first.p90 ? second : first;
  return { p50: best.p50, p90: best.p90, p95: best.p95, firstMs: first.firstMs + second.firstMs };
};

/** Runs `attempt(retry)` once, and once more (never again) when p90 >= gate. */
export async function warmUpGated(
  attempt: (retry: boolean) => Promise<WarmUpResult>,
  gateMs: number,
): Promise<WarmUpResult & { attempts: number }> {
  const first = await attempt(false);
  if (first.p90 < gateMs) return { ...first, attempts: 1 };
  const second = await attempt(true);
  const best = pickAttempt(first, second);
  // the first attempt's timed runs also count as start-up time
  return { ...best, attempts: 2 };
}

/** Steps a CPU warm-up judges: p90 of the last 10 ignores one outlier. */
const CPU_RUNS = 10;
/** Longest wait for the speed to settle: every CPU worker after the first one in the extension process starts 1.6× slower for about 8 steps. */
export const CPU_SETTLE_MS = 20_000;

/**
 * CPU warm-up against a step limit. It ends when the last 10 steps pass, or after CPU_SETTLE_MS (too slow). On a very slow
 * machine it ends at once: after the first, untimed step when that took over 4× the limit, or when 2 timed steps take over 2×.
 */
export async function warmUpCpu(step: () => Promise<void>, limitMs: number, now: () => number = () => performance.now()): Promise<WarmUpResult> {
  const timed = async (): Promise<number> => {
    const t = now();
    await step();
    return now() - t;
  };
  const firstMs = await timed();
  if (firstMs > 4 * limitMs) return { p50: firstMs, p90: firstMs, p95: firstMs, firstMs };
  const times: number[] = [];
  const start = now();
  for (;;) {
    times.push(await timed());
    const last = times.slice(-CPU_RUNS);
    const hopeless = times.length === 2 && Math.min(...times) > 2 * limitMs;
    const settled = last.length === CPU_RUNS && (percentile(last, 0.9) <= limitMs || now() - start >= CPU_SETTLE_MS);
    if (hopeless || settled) return { p50: percentile(last, 0.5), p90: percentile(last, 0.9), p95: percentile(last, 0.95), firstMs };
  }
}
