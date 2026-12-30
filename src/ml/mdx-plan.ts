// Segment planning for the default model (MDX-Net 9482): how many STFT frames the model sees per step, for a delay
// budget and the speed of this GPU. Pure (no ORT, no DOM), so Node can test it; the ML worker measures the speed and
// checks the plan. Same idea as rof-plan.ts: a longer segment gives the model more context but delays the output more.
//
// One step runs the model over a segment of `frames` frames, 50 % overlap, so the block is half a segment. Output is
// delayed by one segment + KARAOKE_TAIL + slack (the time a step may take) + one quantum.
import { KARAOKE_TAIL, ML_QUANTUM, ML_SAMPLE_RATE, ML_SLACK_SAMPLES, type MlGeometry } from '../worklet/protocol';

/** The shipped segment (`ML_LATENCY_SAMPLES`, 1.97 s): the least delay, and the plan for every budget below the next size. */
export const MDX_T_MIN = 64;
/** Longest segment (6 s, the usual MDX-Net training length): beyond it the model sees spans it was not trained on, and memory grows. */
export const MDX_T_MAX = 256;
/** The U-Net halves the time axis repeatedly, so a segment must be a multiple of 32 frames (measured: 100 fails in ORT). */
export const MDX_T_STEP = 32;
/** A step must finish in `slack / MARGIN`: the same 1.5 as the warm-up gate of the default segment. */
export const MDX_MARGIN = 1.5;
const SAMPLES_PER_MS = ML_SAMPLE_RATE / 1000;

/** STFT geometry of one MDX-Net model. `compensate` multiplies the output spectrum (UVR's per-model gain). `tail`: samples the result waits for the Karaoke combine (0 for a vocal-only model). */
export interface MdxConfig { nFft: number; hop: number; bins: number; frames: number; compensate: number; tail: number }
/** The shipped compat model (9482). */
export const MDX_COMPAT: MdxConfig = { nFft: 4096, hop: 1024, bins: 2048, frames: 64, compensate: 1, tail: KARAOKE_TAIL };
/** Kim Vocal 2 (UVR MDX-Net, native dim_t 256): the frames come from the caller / planner, 64 here is a placeholder default. */
export const MDX_KIM2: MdxConfig = { nFft: 7680, hop: 1024, bins: 3072, frames: 64, compensate: 1.009, tail: 0 };

/** Samples of a segment of `frames` frames (no centre padding). */
export const mdxSegment = (frames: number, cfg: MdxConfig = MDX_COMPAT): number => (frames - 1) * cfg.hop + cfg.nFft;

const alignUp = (n: number): number => Math.ceil(n / ML_QUANTUM) * ML_QUANTUM;

/** Block geometry of a segment with `slack` samples of compute allowance. */
export function mdxGeometry(frames: number, slack: number, cfg: MdxConfig = MDX_COMPAT): MlGeometry {
  const segment = mdxSegment(frames, cfg);
  return {
    block: segment / 2,
    resultOffset: segment / 2 + cfg.tail,
    latency: segment + cfg.tail + slack + ML_QUANTUM,
    warmupP90Ms: slack / SAMPLES_PER_MS / MDX_MARGIN,
  };
}

/** Slack for a segment: the default one, or what the predicted step needs (the time is linear in the frames). */
export const mdxSlack = (frames: number, baseMs: number): number =>
  Math.max(ML_SLACK_SAMPLES, alignUp(MDX_MARGIN * baseMs * (frames / MDX_T_MIN) * SAMPLES_PER_MS));

/**
 * The longest segment whose delay fits `delaySamples` for a GPU whose step at MDX_T_MIN frames takes `baseMs`, or null
 * when even the shipped segment does not fit (the GPU is too slow). latency ≤ delaySamples always.
 */
export function planMdx(delaySamples: number, baseMs: number, cfg: MdxConfig = MDX_COMPAT): { frames: number; geometry: MlGeometry } | null {
  for (let frames = MDX_T_MAX; frames >= MDX_T_MIN; frames -= MDX_T_STEP) {
    const geometry = mdxGeometry(frames, mdxSlack(frames, baseMs), cfg);
    if (geometry.latency <= delaySamples) return { frames, geometry };
  }
  return null;
}

// The CPU (wasm) plan. Unlike planMdx it is fed the WHOLE step (MDX + FFT + Spleeter), and a step must also fit its block:
// on a GPU a step is far shorter than its block, on a CPU it is not.
/** A step must leave 1.2× inside its block: the slack absorbs one slow step, but only spare block time pays a backlog back. */
export const CPU_BLOCK_MARGIN = 1.2;

/** The longest whole step (ms) a segment of `frames` frames may take for a delay budget: it fits its block (CPU_BLOCK_MARGIN) and the delay (slack = MDX_MARGIN × step). */
export function cpuStepLimitMs(delaySamples: number, frames: number = MDX_T_MIN): number {
  const fixed = mdxGeometry(frames, 0);
  const slack = Math.floor((delaySamples - fixed.latency) / ML_QUANTUM) * ML_QUANTUM;
  if (slack < ML_SLACK_SAMPLES) return 0;
  return Math.min(fixed.block / CPU_BLOCK_MARGIN, slack / MDX_MARGIN) / SAMPLES_PER_MS;
}

/**
 * The longest segment (up to `maxFrames`) the CPU can run live within `delaySamples`, or null (too slow). `stepMs`: the whole
 * step at MDX_T_MIN frames; longer segments are predicted linearly. `warmupP90Ms` of the result is the step limit to verify.
 */
export function planMdxCpu(delaySamples: number, stepMs: number, maxFrames: number = MDX_T_MAX): { frames: number; geometry: MlGeometry } | null {
  for (let frames = maxFrames; frames >= MDX_T_MIN; frames -= MDX_T_STEP) {
    const limit = cpuStepLimitMs(delaySamples, frames);
    if (stepMs * (frames / MDX_T_MIN) > limit) continue;
    return { frames, geometry: { ...mdxGeometry(frames, mdxSlack(frames, stepMs)), warmupP90Ms: limit } };
  }
  return null;
}
