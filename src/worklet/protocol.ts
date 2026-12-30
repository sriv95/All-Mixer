import type { InstalledModel, ModelId } from '../shared/model-store';
import type { SpeedCache } from '../ml/plan-cache';
import type { SegmemMode } from '../shared/segmem-mode';
// Contract between the content-script audio engine and the separator AudioWorklet.
// Imported by both sides, so it must not touch DOM or worklet globals.

/**
 * Realm-safe ArrayBuffer check for data that came through postMessage. `x instanceof ArrayBuffer` is false in Firefox when the
 * buffer was made by another realm (content script vs page), so every reply was dropped; the tag and byteLength do not depend on it.
 */
export function isArrayBuffer(x: unknown): x is ArrayBuffer {
  return Object.prototype.toString.call(x) === '[object ArrayBuffer]';
}

/** Messages dropped by a type or size guard, per site. A silent drop looks like a hung model, so the first few are logged. */
export const droppedMessages: Record<string, number> = {};
export function noteDrop(site: string, data: unknown, want?: number): void {
  const n = (droppedMessages[site] = (droppedMessages[site] ?? 0) + 1);
  if (n <= 3) {
    const got = isArrayBuffer(data) ? `ArrayBuffer(${data.byteLength})` : Object.prototype.toString.call(data);
    console.debug(`[all-mixer] dropped message at ${site}: got ${got}${want === undefined ? '' : `, want ${want} bytes`} (#${n})`);
  }
}

export const SEPARATOR_PROCESSOR = 'all-mixer-separator';
/** Path of the bundled worklet module inside the extension (web-accessible). */
export const SEPARATOR_MODULE_PATH = 'worklet/separator-worklet.js';

/**
 * ML engine geometry, at the model rate. The graph runs at this rate so the worklet and the
 * models share one sample clock (no resampler).
 */
export const ML_SAMPLE_RATE = 44100;
/** MDX-Net 9482 segment: T = 64 STFT frames (n_fft 4096, hop 1024) = (T − 1)·1024 + 4096 samples. */
export const MDX_SEGMENT = 68608;
/** Segment hop (50 % overlap) = samples per block sent to the ML worker. */
export const ML_BLOCK = MDX_SEGMENT / 2;
/**
 * Karaoke tail: the Karaoke combine re-runs an STFT (n_fft 4096) over x − vocal, so output sample n is
 * complete only once the frames that cover it have their whole 4096 input samples. Fixed lag of one frame.
 */
export const KARAOKE_TAIL = 4096;
/** A returned block covers input samples [blockStart − this, blockStart − this + ML_BLOCK). */
export const ML_RESULT_OFFSET = ML_BLOCK + KARAOKE_TAIL;
/** Algorithmic delay: a cross-fade region needs its whole next segment (2·ML_BLOCK), plus the Karaoke tail. */
export const ML_ALGO_SAMPLES = MDX_SEGMENT + KARAOKE_TAIL;
/** Compute slack: 319 ms, ≥ 2× the MDX response p95 (152 ms WebGPU compute, SRI-100/116). */
export const ML_SLACK_SAMPLES = 14080;
/** One render quantum, so the worklet can decide ML vs the original mix for a block one quantum before it starts. */
export const ML_QUANTUM = 128;
/** ML output delay: 72704 + 14080 + 128 = 86912 samples = 1970.9 ms at 44.1 kHz. */
export const ML_LATENCY_SAMPLES = ML_ALGO_SAMPLES + ML_SLACK_SAMPLES + ML_QUANTUM;

/** Gain AudioParams (linear, 0–6 = 0–600 %). */
export const PARAM_VOCAL = 'vocalGain';
export const PARAM_INSTRUMENTAL = 'instrumentalGain';
/** Split instrumental: the drums and the rest of the instrumental, each a gain on top of the instrumental one. */
export const PARAM_DRUMS = 'drumsGain';
export const PARAM_OTHERS = 'othersGain';
export const PARAM_GUITAR = 'guitarGain';
/** The all-stems model (BS-RoFormer SW) also takes the bass and the piano out of the instrumental. */
export const PARAM_BASS = 'bassGain';
export const PARAM_PIANO = 'pianoGain';

/** bypass = the original mix, unprocessed, no added delay. */
export type MlEngine = 'bypass' | 'ml';
export type MlReason = 'auto' | 'deadline-miss';

export type ToWorklet =
  /** Start (reset + run the separator, in `engine`, default bypass) or stop (output silence, no CPU). */
  | { type: 'active'; on: boolean; engine?: MlEngine; reason?: MlReason }
  /** Drop buffered audio, e.g. after a seek. */
  | { type: 'flush' }
  /** Pause: fade to silence and freeze the delay line (nothing read, nothing written, no input to the ML stream). */
  | { type: 'hold' }
  /** Play: fade back in and resume from the frozen position. */
  | { type: 'release' }
  /** The real audio starts now (after a seek, or a new video): answer with `audible` once it comes out of the delay line. */
  | { type: 'expect-audio' }
  /** Direct channel to the ML worker (blocks out, vocal blocks back). */
  | { type: 'ml-port'; port: MessagePort }
  /** Switch engine while running. The worklet answers with an `engine` message. */
  | { type: 'engine'; engine: MlEngine; reason: MlReason }
  /** Block geometry of the ML model that will use the port. Only valid on the original mix; resets the ML stream. */
  | { type: 'model'; model: MlModel }
  /** The same, for a geometry the ML worker chose at run time (RoFormer chunk planning). */
  | { type: 'geometry'; geometry: MlGeometry };

export type FromWorklet =
  /**
   * The engine changed (requested, or ML → bypass after missed deadlines).
   * `at` is the context time of the first input sample played with the new delay (input time:
   * that sample is heard `newDelay / sampleRate` later).
   */
  | { type: 'engine'; engine: MlEngine; reason: MlReason; at: number }
  /** The audio announced by `expect-audio` is now at the worklet's output (immediately without a delay). */
  | { type: 'audible' };

/**
 * Block buffers on the ML port: [epoch f64, start f64, then f32 × block × planes] (4 planes, 2 more for each of the drum and guitar stages, bass, piano).
 * The worklet sends input L, R at `start`. The worker sends the same buffer back with
 * "vocal for the instrumental" L, R (the Karaoke instrumental is x − this) followed by the MDX vocal
 * L, R (A cappella) and, with the drum stage, the drums L, R, then with the guitar stage the guitar L, R (parts of the instrumental), and `start` moved back by
 * the geometry's resultOffset, or `start` = −1 when it has no result.
 * Buffers are transferred both ways, so the pool is reused without allocation.
 */
export const ML_HEADER_BYTES = 16;
export const ML_BUFFER_BYTES = ML_HEADER_BYTES + 4 * ML_BLOCK * 4;

/** Control messages between the content script and the ML worker (via the ml.html iframe). */
export const ML_PAGE_PATH = 'ml/ml.html';
export const ML_INIT = 'all-mixer-ml-init';
/** Sent to a bare ml.html iframe (no worker) with one port: the stem cache requests then flow on that port (src/shared/stem-cache.ts). */
export const STEM_INIT = 'all-mixer-stem-init';
/** The ML_INIT message also carries `model: MlModel`, `delayMs` (the delay budget: it sets the RoFormer chunk and the MDX segment; null = the 2 s default) and `drums` / `guitar` (split the drums / the guitar out of the instrumental), `gpu: GpuPreference` and `offline` (an export: no real-time speed gate). */
/** Warm-up gate: p90 of 20 timed runs (ignores the two slowest) of one MDX block step (analyze + model + synthesize) must leave ≥ 1.5× in the 319 ms compute slack (~213 ms). The runtime deadline-miss fallback is the final guard. */
export const ML_WARMUP_P90_MS = (ML_SLACK_SAMPLES / ML_SAMPLE_RATE) * 1000 / 1.5;

/**
 * ML models the engine can run. 'mdx' is the shipped MDX-Net 9482 + Spleeter pipeline. The others are Mel-Band
 * RoFormers (fp16), downloaded on request (src/shared/model-store.ts ModelId): one big model each, no Spleeter mask,
 * short chunks so they fit the delay. 'deux' = becruily's 2-stem model, vocal stem (menu: Best Vocal, needs a good GPU). 'sw' = BS-RoFormer SW, one pass for
 * six stems (vocals, drums, bass, guitar, piano, other; menu: Best Instrumental): it replaces the vocal model and the
 * split stages, and its reply carries the drums, guitar, bass and piano planes.
 */
export type MlModel = 'mdx' | 'duality' | 'deux' | 'sw';
/** Which GPU the ML worker asks WebGPU for. Chrome cannot list adapters, only prefer one: 'auto' leaves the choice to the browser. */
export type GpuPreference = 'auto' | 'high-performance' | 'low-power';
export const GPU_PREFERENCES: readonly GpuPreference[] = ['auto', 'high-performance', 'low-power'];
export const ML_MODELS: readonly MlModel[] = ['mdx', 'duality', 'deux', 'sw'];

/** Block geometry of one model: what the worklet, the worker and the delay math must agree on. */
export interface MlGeometry {
  /** Samples per block sent to the worker. */
  block: number;
  /** A returned block covers input [blockStart − resultOffset, + block). */
  resultOffset: number;
  /** Output delay of the ML engine, samples. */
  latency: number;
  /** Warm-up gate: the p90 of one block step must stay under this (ms). */
  warmupP90Ms: number;
  /** Drum stage on (src/ml/scnet.ts): the block buffer carries a drums plane pair too (6 planes instead of 4). */
  drums?: boolean;
  /** Guitar stage on (src/ml/guitar-stage.ts): two more planes after the drums, if any. */
  guitar?: boolean;
  /** Bass and piano (the all-stems model): two more planes each, after the guitar. */
  bass?: boolean;
  piano?: boolean;
  /** Block buffers in the worklet's pool (default 4): more when a stage run stops the worker for several blocks (rof-plan.ts poolFor). */
  pool?: number;
  /** Debug (the ML timing flag): log `[leak]` lines on a deadline miss. */
  debug?: boolean;
}

/**
 * RoFormer: the model sees a chunk of 111 STFT hops (n_fft 2048, hop 441; 112 frames with centre padding)
 * = 48951 samples = the newest block plus the 9271 samples before it. It runs once per block (MDX's 50 % overlap
 * would double the cost; one 112-frame fp16 run is ~620 ms on an M1 with WebGPU). Block b completes input
 * [bH − R, (b + 1)H − R), R = 8832 (0.2 s): the first R samples cross-fade with the tail of the previous chunk;
 * the first 439 samples of the chunk are context only (the model is worst at its edges).
 * Block, overlap and slack are whole render quanta: the worklet core needs them aligned to its 128-sample grid.
 */
export const ROF_BLOCK = 39680; // 310 quanta
export const ROF_OVERLAP = 8832; // 69 quanta
export const ROF_CHUNK = 48951;
/** Compute slack 885 ms (the model step has to finish inside it); latency stays under 2 s: 87680 = 1.988 s. */
const ROF_SLACK_SAMPLES = 39040; // 305 quanta
export const ROF_LATENCY_SAMPLES = ROF_BLOCK + ROF_OVERLAP + ROF_SLACK_SAMPLES + ML_QUANTUM;

const ROF_GEOMETRY: MlGeometry = {
  block: ROF_BLOCK,
  resultOffset: ROF_OVERLAP,
  latency: ROF_LATENCY_SAMPLES,
  warmupP90Ms: ((ROF_SLACK_SAMPLES / ML_SAMPLE_RATE) * 1000) / 1.15,
};

export const GEOMETRY: Readonly<Record<MlModel, MlGeometry>> = {
  mdx: { block: ML_BLOCK, resultOffset: ML_RESULT_OFFSET, latency: ML_LATENCY_SAMPLES, warmupP90Ms: ML_WARMUP_P90_MS },
  duality: ROF_GEOMETRY, // placeholder until the worker's plan arrives with `ready`
  deux: ROF_GEOMETRY,
  sw: ROF_GEOMETRY,
};

/** The parts of the instrumental a stage or the all-stems model can take out, in the order of the reply planes after the vocal ones. */
export const PARTS = ['drums', 'guitar', 'bass', 'piano'] as const;

/** Planes of a block buffer: input / Vk L, R, vocal L, R, then a pair for each of the PARTS that is on (drums, guitar, bass, piano). */
export const planesFor = (g: Pick<MlGeometry, (typeof PARTS)[number]>): number => 4 + 2 * PARTS.filter((p) => g[p]).length;
export const bufferBytes = (g: MlGeometry): number => ML_HEADER_BYTES + planesFor(g) * g.block * 4;

export type ToMlWorker = { type: 'dispose' };

export type FromMlWorker =
  | {
      type: 'ready';
      /** What runs the model: 'cpu' only without a usable GPU (src/shared/device.ts). */
      device?: MlDevice;
      /** CPU only: wasm threads in use. */
      threads?: number;
      /** Warm-up inference times, ms. */
      p50: number;
      p90: number;
      p95: number;
      createMs: number;
      adapter: string;
      /** RoFormer, or with the drum stage: the block geometry the worker planned and checked (the selector sends it to the worklet); plain MDX: absent. */
      geometry?: MlGeometry;
      /** RoFormer: the GPU speed the plan came from, for the extension page to remember (src/ml/plan-cache.ts). */
      speed?: { key: string; baseMs: number };
    }
  /** No usable WebGPU (none, fallback adapter, or the model failed to load). */
  | {
      type: 'unavailable';
      reason: string;
      device?: MlDevice;
      /** CPU only: the speed test refused live separation (Preload still works). */
      tooSlow?: boolean;
    };

/** Worker → ml page only (never forwarded): a playing RoFormer step overshot its gate; the page remembers this slower speed for the next plan. */
export type MlSpeedMsg = { type: 'speed'; key: string; baseMs: number };
/** Dev timing only (`timing` flag): one profiler record, kept by ml-page in window.__amProf for a test driver. */
export type MlProfMsg = { type: 'prof'; rec: Record<string, number | string> };

/** Page → worker init (iframe page forwards the ML port from the content script). */
/** What separates: the GPU (WebGPU) or the CPU (wasm). */
export type MlDevice = 'gpu' | 'cpu';

export type MlWorkerInit = { type: 'init'; /** The downloaded fp32 Default files, for the CPU whatever model is selected. */ compatInstalled?: InstalledModel; speeds?: SpeedCache; appVersion?: string; model: MlModel; port: MessagePort; modelUrl: string; mdxUrl: string; installed?: InstalledModel; /** The id whose files `installed` describes (their names); absent = `model`. Duality: 'duality-mem' or the legacy 'duality'. */ installedId?: ModelId; delayMs?: number | null; drums?: boolean; guitar?: boolean; gpu?: GpuPreference; drumsInstalled?: InstalledModel; guitarInstalled?: InstalledModel; /** Export: the blocks do not have to keep up with real time, so the speed gates are skipped (src/export/). */ offline?: boolean; wasmBase: string; stallMs?: number; stallAfterMs?: number; timing?: boolean; /** Dev flag (src/ml/segmem.ts): URL of the cached Duality graph; absent = off. */ segmemUrl?: string; /** Dev override of the cached frames (src/ml/segmem.ts); absent = ceil(block / hop). */ segmemKeep?: number; /** Dev switch (src/ml/segmem.ts): every step runs with keep 0 and an empty cache, the cache is never fed forward. */ segmemEmpty?: boolean; /** Dev switch (src/ml/segmem.ts): localStorage['allMixer.segmem'] = '0' keeps memory off on a memory file. */ segmemOff?: boolean; /** Dev switch (src/ml/segmem.ts): localStorage['allMixer.segmemForce'] = '1' skips the plan and memory-on warm-up speed gates of a memory file. */ segmemForce?: boolean; /** Session memory setting (src/shared/segmem-mode.ts); absent = 'auto'. The worker ignores it for models without a memory file. */ segmemMode?: SegmemMode };

/** Pitch AudioParams (semitones): the vocal and the instrumental get their own shifter (src/worklet/pitch-shifter.ts). */
export const PARAM_VOCAL_PITCH = 'vocalPitch';
export const PARAM_INSTRUMENTAL_PITCH = 'instrumentalPitch';
/** Pitch shifter grain window, samples. */
export const PITCH_WINDOW = 2048;
/** Delay the pitch stage adds to everything the worklet plays (also at 0 semitones, so the delay never jumps), samples: half a window. */
export const PITCH_LATENCY_SAMPLES = PITCH_WINDOW / 2;
