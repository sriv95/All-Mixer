// ML worker (runs inside the ml.html iframe, which gets a real WebGPU adapter): receives block
// buffers from the separator worklet on a MessagePort, runs MDX-Net 9482 (vocal) and the Spleeter vocals
// model (Karaoke mask) with onnxruntime-web (webgpu EP, or the wasm EP without a usable GPU; one run in flight at a time) and sends the
// same buffers back with the Vk and vocal blocks (src/ml/pipeline.ts). With model 'deux' or 'sw' it runs the
// Mel-Band RoFormer core instead (src/ml/roformer.ts): the vocal block is both Vk and the A cappella. With `drums`
// either engine is wrapped by the drum stage (src/ml/drum-engine.ts): SCNet Tran Small takes the drums out of the
// instrumental and the reply carries them as two more planes.
import {
  ML_BLOCK,
  ML_HEADER_BYTES,
  ML_SAMPLE_RATE,
  ML_WARMUP_P90_MS,
  ML_RESULT_OFFSET,
  GEOMETRY,
  type FromMlWorker,
  type MlSpeedMsg,
  type MlProfMsg,
  type MlGeometry,
  type MlWorkerInit,
  isArrayBuffer,
  noteDrop,
} from '../worklet/protocol';
import { CTX, BINS } from './stream';
import { MDX_BINS } from './mdx';
import { MDX_T_MIN, cpuStepLimitMs, planMdx, planMdxCpu } from './mdx-plan';
import { MlPipeline, type Models } from './pipeline';
import { warmUp, warmUpCpu, warmUpGated, type WarmUpResult } from './warmup';
import { makeStall, type StallOpts } from './stall';
import { MlTiming, leakReason } from './timing';
import { adapterName as nameOfAdapter } from '../shared/gpu';
import { cpuThreads, detectDevice, effectiveAudio } from '../shared/device';
import { opfsFiles, readModelFile } from '../shared/model-files';
import { MEMORY_ID, MODEL_FORMAT, MODEL_LABEL, modelFileNames, type InstalledModel, type ModelId } from '../shared/model-store';
import { RoformerStream, DEFAULT_ROF_GEOMETRY, SW_BASE_GEOMETRY, type RoformerMeta } from './roformer';
import { BASE_FRAMES, CPU_DELAY_RANGE, DELAY_RANGE, DRUM_STAGE, drumRuns, gateMs, planMdxDrums, planRof, poolFor, stepMs, type RofGeometry, type StageCost, type StageShape } from './rof-plan';
import { withStages, type BlockEngine, type SplitStage } from './drum-engine';
import { GuitarStage, guitarGeometry, stageShape } from './guitar-stage';
import { lookupSpeed, slowerSpeed, speedKey } from './plan-cache';
import { profAdd, profFlush, profNow, setProfSink } from './prof';
import { SegmemState, segmemModel, hasMemoryInputs, segmemLayout, segmemOutNames, segmemKeepFeed, SEGMEM_MAX_LAYERS, type SegmemCall } from './segmem';
import { LATE_OFF_AT, LateGate, relaxedMargin, runLadder, planWithLadder, alwaysOnCause, speedMemoryPart, rememberedStart } from './segmem-ladder';
import { effectiveSegmemMode } from '../shared/segmem-mode';
import { DrumStage, SC_BINS, SC_FRAMES, SC_INPUT, type ScnetModelFn } from './scnet';

type Ort = typeof import('onnxruntime-web/webgpu');
type Session = Awaited<ReturnType<Ort['InferenceSession']['create']>>;
type CacheTensor = InstanceType<Ort['Tensor']>;
const costOf = (s: Split): StageCost => ({ ...s.shape, ms: s.ms });
const runsMs = (stages: readonly Split[]): number => stages.reduce((sum, s) => sum + s.ms, 0);

/** A split stage (the drum model, or the guitar model): its model call, the p90 of one run (ms) and what the planners need to know. */
interface Split {
  id: 'drums' | 'guitar';
  run: ScnetModelFn;
  ms: number;
  stage: SplitStage;
  shape: StageShape;
}

const ctx = self as unknown as { postMessage(m: FromMlWorker | MlSpeedMsg | MlProfMsg): void; onmessage: ((e: MessageEvent<MlWorkerInit>) => void) | null };

const unavailable = (reason: string): void => ctx.postMessage({ type: 'unavailable', reason });

async function start(init: MlWorkerInit): Promise<void> {
  if (init.timing) {
    let n = 0; // one record per model step (session.run + readback), see prof.ts
    setProfSink((r) => { ctx.postMessage({ type: 'prof', rec: { i: n + 1, at: Math.round(performance.now()), ...r } }); console.info(`[all-mixer ml] [prof] ${JSON.stringify({ i: ++n, at: Math.round(performance.now()), ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Math.round(v * 10) / 10])) })}`); });
  }
  // 1. WebGPU probe first: without a usable GPU the Fast (Default) model runs on the CPU, whatever is selected.
  const gpu = (navigator as Navigator & { gpu?: { requestAdapter(options?: { powerPreference: 'high-performance' | 'low-power' }): Promise<GPUAdapterLike | null> } }).gpu;
  const device = await detectDevice(gpu);
  let f16 = false;
  let adapterName = 'CPU';
  if (device === 'cpu') {
    init = { ...effectiveAudio({ ...init, mlModel: init.model, splitInstrumental: !!init.drums, splitGuitar: !!init.guitar }, device), model: 'mdx', drums: false, guitar: false, installed: init.compatInstalled };
  } else {
    if (!gpu) return unavailable('no navigator.gpu in the worker');
    let adapter: GPUAdapterLike | null;
    try {
      adapter = await gpu.requestAdapter(init.gpu && init.gpu !== 'auto' ? { powerPreference: init.gpu } : undefined);
    } catch (e) {
      return unavailable(`requestAdapter failed: ${String(e)}`);
    }
    if (!adapter) return unavailable('no WebGPU adapter');
    if (adapter.isFallbackAdapter) return unavailable('only a fallback (software) WebGPU adapter');
    // The packed Default models, the RoFormers and the guitar model are fp16: ORT's WebGPU EP then emits f16 shaders and
    // session creation throws without this feature (e.g. Polaris / RX 590). Only the downloaded fp32 Default ('compat') and SCNet run there.
    f16 = !!adapter.features?.has('shader-f16');
    if (!f16 && init.model !== 'mdx') return unavailable(`${MODEL_LABEL[init.model as ModelId]} is not supported on this GPU (no fp16)`);
    if (!f16 && init.guitar) return unavailable(`${MODEL_LABEL.guitar} is not supported on this GPU (no fp16)`);
    const info = adapter.info ?? {};
    adapterName = nameOfAdapter(info);
    if (init.model !== 'mdx') return startRoformer(init, adapterName);
  }

  // 2. ORT + models.
  let ort: Ort, session: Session, mdxSession: Session, mdxBuf: ArrayBuffer;
  const t0 = performance.now();
  try {
    // The CPU needs the plain wasm build. The webgpu build is asyncify-instrumented: in every worker after the first one
    // its background compile kept a core busy, so CPU steps took 1.6x longer and live was refused.
    ort = device === 'cpu' ? ((await import('onnxruntime-web/wasm')) as unknown as Ort) : await import('onnxruntime-web/webgpu');
    ort.env.wasm.wasmPaths = init.wasmBase;
    // GPU: the webgpu EP does the work, one thread. CPU: the wasm EP (SIMD), ORT drops to 1 thread itself when threads do not work.
    ort.env.wasm.numThreads = device === 'cpu' ? cpuThreads(navigator.hardwareConcurrency) : 1;
    ort.env.wasm.proxy = false;
    if (init.gpu && init.gpu !== 'auto') ort.env.webgpu.powerPreference = init.gpu; // ORT requests its own adapter
    ort.env.logLevel = 'error'; // models declare a dynamic dim; ORT warns VerifyOutputSizes per run
    const opts = { executionProviders: [device === 'cpu' ? 'wasm' : 'webgpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3 } as const;
    let mdxModel: ArrayBuffer, splBuf: ArrayBuffer;
    if (f16) {
      [mdxModel, splBuf] = await Promise.all([init.mdxUrl, init.modelUrl].map(async (u) => (await fetch(u)).arrayBuffer()));
    } else {
      const inst = init.installed;
      if (!inst || inst.format !== MODEL_FORMAT) return unavailable(device === 'cpu' ? 'no usable GPU: download the Default model to run it on the CPU' : 'this GPU has no fp16 support: download the Default model for this GPU');
      const [mdxFile, splFile] = modelFileNames('compat');
      [mdxModel, splBuf] = await Promise.all([mdxFile, splFile].map((f) => readModelFile(opfsFiles(), inst.version, f, inst.files[f]).then((x) => x.arrayBuffer())));
    }
    mdxBuf = mdxModel;
    mdxSession = await ort.InferenceSession.create(mdxBuf, opts);
    session = await ort.InferenceSession.create(splBuf, opts);
  } catch (e) {
    return unavailable(`model: ${String(e)}`);
  }
  const createMs = performance.now() - t0;

  let pipeline = device === 'cpu' ? cpuPipeline() : new MlPipeline();
  const mdxInput = new ort.Tensor('float32', pipeline.mdx.x, [1, 4, MDX_BINS, MDX_T_MIN]);
  const splInput = new ort.Tensor('float32', pipeline.spl.x, [2, 1, CTX, BINS]);
  const run = (s: Session, input: unknown) => async (): Promise<Float32Array> => {
    // The input tensor owns the stream's buffer: refreshed in place, so one feed object is reused.
    const out = await s.run({ [s.inputNames[0]]: input as never });
    const t = out[s.outputNames[0]];
    const data = (await t.getData()) as Float32Array;
    t.dispose();
    return data;
  };
  let runMdx = run(mdxSession, mdxInput);
  const runSpl = run(session, splInput);

  if (device === 'cpu') {
    // A longer segment on a session of its own, as on the GPU below.
    const longer = async (frames: number) => {
      const s = await ort.InferenceSession.create(mdxBuf, { executionProviders: ['wasm'], graphOptimizationLevel: 'all', logSeverityLevel: 3, freeDimensionOverrides: { T: frames } });
      const p = cpuPipeline(frames);
      return { pipeline: p, mdx: run(s, new ort.Tensor('float32', p.mdx.x, [1, 4, MDX_BINS, frames])), release: () => void s.release() };
    };
    return startCpu(init, pipeline, runMdx, runSpl, longer, ort.env.wasm.numThreads ?? 1, createMs);
  }

  // 3. Warm-up on noise: 3 untimed runs (shader compile, first upload; their time is added to
  // createMs), then 20 timed MDX block steps (analyze + model + synthesize), which is what has to
  // meet the block deadline. The gate uses p90 of n=20 (ignores the two slowest), so a cold-cache outlier is tolerated.
  // If p90 is still over the gate, one more attempt (skip 0, n 20, caches are warm) runs here, before
  // `ready`, and the attempt with the lower p90 wins. Worst case ~2 x 23 steps (~2.8 s each at ~140 ms).
  // The Spleeter model gets 3 untimed runs (shader compile).
  const noise = (n: number): Float32Array => Float32Array.from({ length: n }, () => Math.random() * 2 - 1);
  const nl = noise(pipeline.block), nr = noise(pipeline.block);
  const ol = new Float32Array(pipeline.block), or = new Float32Array(pipeline.block);
  let wu: WarmUpResult & { attempts: number };
  try {
    const step = () => pipeline.mdx.process(nl, nr, runMdx, ol, or);
    wu = await warmUpGated((retry) => warmUp(step, retry ? { skip: 0, n: 20 } : { skip: 3, n: 20 }), ML_WARMUP_P90_MS);
    const s0 = performance.now();
    for (let i = 0; i < 3; i++) await runSpl();
    wu.firstMs += performance.now() - s0;
  } catch (e) {
    return unavailable(`warm-up: ${String(e)}`);
  }
  pipeline.reset();
  // Split instrumental: the drum and guitar models join the engine, and the plan (delay, speed check) is the worker's own.
  let stages: Split[] = [];
  let geometry: MlGeometry | undefined;
  if (init.drums || init.guitar) {
    if (wu.p90 >= ML_WARMUP_P90_MS && !init.offline) return unavailable(`too slow on this device (p90 ${wu.p90.toFixed(1)} ms)`);
    const d = await loadStages(ort, init);
    if (typeof d === 'string') return unavailable(d);
    stages = d;
    // An export does not have to keep up with real time: only the block shape matters, so the plan is made for a fast GPU.
    geometry = (init.offline ? planMdxDrums(1, stages.map((s) => ({ ...costOf(s), ms: 1 }))) : planMdxDrums(wu.p90, stages.map(costOf))) ?? undefined;
    if (!geometry) return unavailable(`too slow for the split (the vocal model takes ${wu.p90.toFixed(0)} ms per block, ${stages.map((s) => `the ${s.id} model ${s.ms.toFixed(0)} ms per run`).join(', ')})`);
    geometry.drums = init.drums === true;
    geometry.guitar = init.guitar === true;
    geometry.pool = poolFor(runsMs(stages), (ML_BLOCK / ML_SAMPLE_RATE) * 1000); // stage runs stop the block loop
  }

  // 4. A longer segment for a delay limit above the default one: plan it from the speed measured above (linear in the
  // frames), time it on a session of its own (fixed T is faster than a dynamic run), and keep the default segment
  // when it is slower than predicted or does not fit the GPU.
  let baseMs = wu.p90;
  for (let attempt = 0; attempt < 3 && !stages.length; attempt++) {
    const plan = planMdx(((init.delayMs ?? DELAY_RANGE[init.model].min * 1000) / 1000) * ML_SAMPLE_RATE, baseMs);
    if (!plan || plan.frames === MDX_T_MIN) break;
    try {
      const s = await ort.InferenceSession.create(mdxBuf, { executionProviders: ['webgpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3, freeDimensionOverrides: { T: plan.frames } });
      const p = new MlPipeline(undefined, undefined, true, plan.frames);
      const r = run(s, new ort.Tensor('float32', p.mdx.x, [1, 4, MDX_BINS, plan.frames]));
      const bl = noise(p.block), br = noise(p.block), bol = new Float32Array(p.block), bor = new Float32Array(p.block);
      const w = await warmUp(() => p.mdx.process(bl, br, r, bol, bor), { skip: 2, n: 8 });
      if (w.p90 <= plan.geometry.warmupP90Ms) {
        void mdxSession.release();
        mdxSession = s;
        pipeline = p;
        runMdx = r;
        geometry = plan.geometry;
        wu = { ...wu, p50: w.p50, p90: w.p90, p95: w.p95, firstMs: wu.firstMs + w.firstMs };
        break;
      }
      baseMs *= w.p90 / (baseMs * (plan.frames / MDX_T_MIN)); // slower than predicted: correct the speed, plan again
      void s.release();
    } catch (e) {
      if (init.timing) console.info(`[all-mixer ml] longer segment failed: ${String(e)}`);
      break; // most likely out of GPU memory
    }
  }
  const models: Models = { mdx: runMdx, spleeter: runSpl };
  const block = pipeline.block;
  if (init.timing && geometry) console.info(`[all-mixer ml] mdx segment ${pipeline.mdx.frames} frames, block ${(block / ML_SAMPLE_RATE).toFixed(2)} s, delay ${(geometry.latency / ML_SAMPLE_RATE).toFixed(2)} s (gate ${geometry.warmupP90Ms.toFixed(1)})`);
  if (init.timing) console.info(`[all-mixer ml] warm-up p50 ${wu.p50.toFixed(1)} p90 ${wu.p90.toFixed(1)} p95 ${wu.p95.toFixed(1)} (gate ${ML_WARMUP_P90_MS.toFixed(1)}), create ${(createMs + wu.firstMs).toFixed(0)} ms, ${adapterName}, ${wu.attempts > 1 ? 'retry' : 'first try'}`);
  ctx.postMessage({ type: 'ready', device: 'gpu', p50: wu.p50, p90: wu.p90, p95: wu.p95, createMs: createMs + wu.firstMs, adapter: adapterName, geometry });

  const mdxEngine = mdxBlockEngine(pipeline, models, stages.length ? ML_RESULT_OFFSET : (geometry?.resultOffset ?? ML_RESULT_OFFSET)); // withStages adds the stage wait itself
  const engine = stages.length ? withStages(mdxEngine, stages) : mdxEngine;
  serve(init.port, engine, { stallMs: init.stallMs ?? 0, stallAfterMs: init.stallAfterMs ?? 5000 }, init.timing ? new MlTiming() : null);
}

/** The Default model (MDX + Spleeter) as a block engine. */
function mdxBlockEngine(pipeline: MlPipeline, models: Models, resultOffset: number): BlockEngine {
  const block = pipeline.block;
  return {
    block,
    resultOffset,
    reset: () => pipeline.reset(),
    // Vk in place over the input; the MDX vocal in the second half of the buffer
    process: (d) => pipeline.process(d.subarray(0, block), d.subarray(block, 2 * block), models, d.subarray(0, block), d.subarray(block, 2 * block), d.subarray(2 * block, 3 * block), d.subarray(3 * block)),
    afterReply: () => pipeline.catchUp(models.spleeter),
    misses: () => pipeline.splMisses,
  };
}

/** On the CPU the combine waits for its Spleeter masks: the GPU's 60 ms limit would drop them, and the plan counts the whole step anyway. */
const cpuPipeline = (frames?: number): MlPipeline => new MlPipeline(undefined, 2 ** 30, true, frames);

interface CpuSegment {
  pipeline: MlPipeline;
  mdx: Models['mdx'];
  release: () => void;
}

/** A whole CPU step (MDX + FFT + Spleeter) on noise, the thing a live plan must time. */
function cpuStep(engine: BlockEngine): () => Promise<void> {
  const noise = Float32Array.from({ length: 4 * engine.block }, () => Math.random() * 2 - 1);
  const data = new Float32Array(noise.length);
  return async () => {
    data.set(noise);
    await engine.process(data);
    await engine.afterReply?.();
  };
}

/**
 * The Default model on the CPU. Preload and Export have no speed gate. Live starts only if the whole step passes the CPU plan
 * (mdx-plan.ts planMdxCpu); otherwise the result is `unavailable` with `tooSlow`.
 */
async function startCpu(init: MlWorkerInit, pipeline: MlPipeline, mdx: Models['mdx'], spleeter: Models['spleeter'], longer: (frames: number) => Promise<CpuSegment>, threads: number, createMs: number): Promise<void> {
  const delaySamples = (Math.max(init.delayMs ?? 0, CPU_DELAY_RANGE.min * 1000) / 1000) * ML_SAMPLE_RATE;
  const limitMs = cpuStepLimitMs(delaySamples);
  let engine = mdxBlockEngine(pipeline, { mdx, spleeter }, ML_RESULT_OFFSET);
  let geometry: MlGeometry = GEOMETRY.mdx;
  let wu: WarmUpResult;
  try {
    const step = cpuStep(engine);
    wu = init.offline ? await warmUp(step, { skip: 0, n: 1 }) : await warmUpCpu(step, limitMs);
  } catch (e) {
    return unavailable(`warm-up: ${String(e)}`);
  }
  if (!init.offline) {
    let plan = planMdxCpu(delaySamples, wu.p90);
    if (!plan) return ctx.postMessage({ type: 'unavailable', device: 'cpu', tooSlow: true, reason: `too slow on this CPU for live (a step takes ${wu.p90.toFixed(0)} ms on ${threads} ${threads === 1 ? 'thread' : 'threads'}, limit ${limitMs.toFixed(0)} ms)` });
    if (plan.frames > MDX_T_MIN) {
      try {
        const seg = await longer(plan.frames);
        const e = mdxBlockEngine(seg.pipeline, { mdx: seg.mdx, spleeter }, plan.geometry.resultOffset);
        const w = await warmUpCpu(cpuStep(e), plan.geometry.warmupP90Ms);
        if (w.p90 <= plan.geometry.warmupP90Ms) {
          engine = e;
          wu = { ...w, firstMs: wu.firstMs + w.firstMs };
        } else {
          seg.release();
          plan = planMdxCpu(delaySamples, wu.p90, MDX_T_MIN)!;
        }
      } catch (e) {
        if (init.timing) console.info(`[all-mixer ml] longer segment failed: ${String(e)}`);
        plan = planMdxCpu(delaySamples, wu.p90, MDX_T_MIN)!;
      }
    }
    geometry = plan.geometry;
  }
  engine.reset();
  if (init.timing) console.info(`[all-mixer ml] CPU, ${threads} threads, full step p50 ${wu.p50.toFixed(0)} p90 ${wu.p90.toFixed(0)} ms (limit ${limitMs.toFixed(0)}), delay ${(geometry.latency / ML_SAMPLE_RATE).toFixed(2)} s, block ${(geometry.block / ML_SAMPLE_RATE).toFixed(2)} s, create ${(createMs + wu.firstMs).toFixed(0)} ms`);
  ctx.postMessage({ type: 'ready', device: 'cpu', threads, p50: wu.p50, p90: wu.p90, p95: wu.p95, createMs: createMs + wu.firstMs, adapter: 'CPU', geometry });
  serve(init.port, engine, { stallMs: init.stallMs ?? 0, stallAfterMs: init.stallAfterMs ?? 5000 }, init.timing ? new MlTiming() : null);
}

/** The stems the all-stems model hands over, as (name, first plane of the reply): the vocal one is both Vk and the A cappella. */
const SW_PLANES = { vocals: 0, drums: 4, guitar: 6, bass: 8, piano: 10 } as const;

/**
 * RoFormer: one fp16 transformer core on WebGPU, STFT / mask / iSTFT in JS. The chunk length is planned from the speed of this GPU.
 * With the 'sw' model (BS-RoFormer SW) the one pass gives six stems: the engine fills the vocal planes and the drums, guitar, bass
 * and piano planes itself (what the drum and guitar stages do for the other models), and the rest of the instrumental is what is left.
 */
let gen = 0; // newest Run of this worker; a warm-up of an older one is discarded
async function startRoformer(init: MlWorkerInit, adapterName: string): Promise<void> {
  const myGen = ++gen;
  const id = init.model as ModelId;
  // Session memory. The dev flag allMixer.segmem='0' (segmemOff) wins over any setting and keeps memory off; mdx has no memory file and ignores the setting.
  const segmemMode = init.segmemOff ? 'off' : effectiveSegmemMode(id, init.segmemMode);
  const sw = id === 'sw';
  let ort: Ort, buf: ArrayBuffer, meta: RoformerMeta;
  const t0 = performance.now();
  if (init.timing) {
    let n = 0; // one record per stream.process step (warm-up steps first), see prof.ts
    setProfSink((r) => console.info(`[all-mixer ml] [prof] ${JSON.stringify({ i: ++n, at: Math.round(performance.now()), ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Math.round(v * 10) / 10])) })}`));
  }
  try {
    ort = await import('onnxruntime-web/webgpu');
    ort.env.wasm.wasmPaths = init.wasmBase;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    if (init.gpu && init.gpu !== 'auto') ort.env.webgpu.powerPreference = init.gpu;
    ort.env.logLevel = 'error';
    const inst = init.installed;
    if (!inst) return unavailable(`the ${MODEL_LABEL[id]} model is not downloaded`);
    if (inst.format !== MODEL_FORMAT) return unavailable(`the ${MODEL_LABEL[id]} model is out of date: download it again`);
    const files = opfsFiles();
    const [onnx, metaFile] = modelFileNames(init.installedId ?? id);
    const [b, m] = await Promise.all([
      // Dev flag (segmem): the cached Duality graph from the extension's own files (public/ml/), not the downloaded model; meta is the same.
      init.segmemUrl && id === 'duality' ? fetch(init.segmemUrl).then((x) => x.arrayBuffer()) : readModelFile(files, inst.version, onnx, inst.files[onnx]).then((x) => x.arrayBuffer()),
      readModelFile(files, inst.version, metaFile, inst.files[metaFile]).then((x) => x.text()),
    ]);
    buf = b;
    meta = JSON.parse(m) as RoformerMeta;
  } catch (e) {
    return unavailable(`model: ${String(e)}`);
  }

  // One session per chunk length: the graph has a dynamic `frames` axis that is fixed per session (faster than a dynamic run).
  interface Run {
    g: RofGeometry;
    session: Session;
    stream: RoformerStream;
    /** One block step in place: analyze + model + synthesize. */
    process: (l: Float32Array, r: Float32Array) => Promise<void>;
    /** The all-stems model: one block step, the stems into `outs[stem]` = [L, R]. */
    processStems: (l: Float32Array, r: Float32Array, outs: ReadonlyArray<readonly [Float32Array, Float32Array] | undefined>) => Promise<void>;
    wu: WarmUpResult;
    /** The graph takes a cache (a memory file, detected from the session inputs) and memory is on for this plan. */
    memory: () => boolean;
    /** Memory off for the rest of this plan (cache dropped, keep 0); the session stays. */
    memoryOff: () => void;
    /** A fresh warm-up on the same session (after memoryOff). */
    rewarm: (w: { skip: number; n: number }) => Promise<WarmUpResult>;
    /** Drops the session and the cache buffers. */
    close: () => void;
    /** Seek, new stream or lost block: the stream's history and the cache. */
    reset: () => void;
  }
  const measure = async (g: RofGeometry, w: { skip: number; n: number }): Promise<Run> => {
    const segmemOn = segmemModel(id); // output locations are looked up by the graph's output names: a file without the cache outputs ignores them
    const session = await ort.InferenceSession.create(buf, { executionProviders: ['webgpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3, freeDimensionOverrides: { frames: g.frames }, ...(segmemOn ? { preferredOutputLocation: Object.fromEntries(segmemOutNames(SEGMEM_MAX_LAYERS).map((n) => [n, 'gpu-buffer' as const])) } : {}) });
    let segmem: SegmemState<CacheTensor> | undefined;
    const close = (): void => {
      segmem?.reset();
      void session.release();
    };
    try {
      const stream = new RoformerStream(meta, g);
      const input = new ort.Tensor('float32', stream.x, [1, g.frames, stream.x.length / g.frames]);
      const run = async (): Promise<Float32Array> => {
        if (segmem) return segmem.step(stream.x);
        const p0 = profNow();
        const out = await session.run({ [session.inputNames[0]]: input });
        const p1 = profNow();
        const t = out[session.outputNames[0]];
        const data = (await t.getData()) as Float32Array;
        const p2 = profNow();
        t.dispose();
        profAdd('frames', g.frames);
        profAdd('model_run', p1 - p0); // upload + dispatch, until session.run resolves
        profAdd('model_getdata', p2 - p1); // wait for the GPU + readback
        profAdd('model_step', p2 - p0); // same boundary as web_bench.mjs: session.run + getData
        profFlush();
        return data;
      };
      if (segmemModel(id) && hasMemoryInputs(session.inputNames)) {
        // Cached graph (memory file: the dev URL or the installed file): x, keep and the fp16 K/V caches (6 layers Duality, 12 deux and sw) in, masks (CPU) and the new caches (fp16 GPU buffers, fed back next step) out.
        const fin = stream.x.length / g.frames;
        const lay = segmemLayout(id, session.inputNames, session.inputMetadata);
        const call: SegmemCall<CacheTensor> = async (x, keep, cache, end) => {
          const p0 = profNow();
          const feeds: Record<string, InstanceType<Ort['Tensor']>> = { x: new ort.Tensor('float32', x, [1, g.frames, fin]), keep: new ort.Tensor('int64', BigInt64Array.from(segmemKeepFeed(keep, end, lay.keep2)), [lay.keep2 ? 2 : 1]) };
          lay.inNames.forEach((n, i) => { feeds[n] = cache ? (cache[i] as InstanceType<Ort['Tensor']>) : new ort.Tensor('float16', new Uint16Array(0), lay.emptyShape); });
          const p1 = profNow();
          const out = await session.run(feeds);
          const p2 = profNow();
          const masks = (await out.masks.getData()) as Float32Array;
          const p3 = profNow();
          out.masks.dispose();
          profAdd('model_feeds', p1 - p0);
          profAdd('model_run', p2 - p1);
          profAdd('model_getdata', p3 - p2);
          return { masks, cache: lay.outNames.map((n) => out[n] as CacheTensor) };
        };
        segmem = new SegmemState(g.frames, g.block, meta.hop, call, init.segmemKeep, !!init.segmemEmpty || segmemMode === 'off');
      }
      // Noise in, noise out: the time of a step does not depend on the content.
      const nl = new Float32Array(g.block), nr = new Float32Array(g.block);
      const ol = new Float32Array(g.block), or = new Float32Array(g.block);
      for (let i = 0; i < g.block; i++) {
        nl[i] = (Math.random() * 2 - 1) * 0.3;
        nr[i] = (Math.random() * 2 - 1) * 0.3;
      }
      // The stems an all-stems step has to make (the rest of the instrumental is what is left): vocals, drums, guitar, bass, piano.
      const want = (meta.stems ?? []).map((n) => (n in SW_PLANES ? ([new Float32Array(g.block), new Float32Array(g.block)] as const) : undefined));
      const rewarm = async (ww: { skip: number; n: number }): Promise<WarmUpResult> => {
        const r = await warmUp(() => (sw ? stream.processStems(nl, nr, run, want) : stream.process(nl, nr, run, ol, or)), ww);
        stream.reset();
        segmem?.reset();
        return r;
      };
      const wu = await rewarm(w);
      return { g, session, stream, close, memory: () => !!segmem?.memory, memoryOff: () => segmem?.setMemoryOff(), rewarm, reset: () => { stream.reset(); segmem?.reset(); }, process: (l, r) => stream.process(l, r, run, l, r), processStems: (l, r, outs) => stream.processStems(l, r, run, outs), wu };
    } catch (e) {
      close();
      throw e;
    }
  };
  // 1. Speed of this GPU: a step at the 2 s geometry (remembered from an earlier warm-up when there is one: the plan is timed and gated below anyway).
  // 2. Plan a chunk for the delay budget. 3. Time the plan itself; when it is slower than predicted, correct the speed and plan again.
  let wantMs = init.delayMs ?? DELAY_RANGE[init.model].min * 1000;
  let chosen = null as Run | null; // set in `search`
  let stages: Split[] = [];
  let note = '';
  const memoryFile = (!!init.segmemUrl && id === 'duality') || (init.installedId !== undefined && (Object.values(MEMORY_ID) as string[]).includes(init.installedId)); // known before the session: the graph's frame cap shapes the plan
  // A remembered speed belongs to the memory state it was measured with ('|mem' / '|nomem' on a memory file; the old key on a file without memory).
  const speedKeyFor = (memoryOn: boolean): string => speedKey({ model: id, modelVersion: init.installed?.version ?? 0, appVersion: init.appVersion ?? '', adapter: adapterName }) + speedMemoryPart(memoryFile, memoryOn);
  /** The memory state `planBaseMs` was measured with: memory on unless Always off or the plan came from the memory-off base. */
  let planBaseMem = segmemMode !== 'off';
  /**
   * The base step with memory on (a memory file; else the only one). `off()` re-times it with memory off on the same session, only when
   * the plan gate refused the memory-on base (planWithLadder); call `done()` when the search is over.
   */
  const measureSpeed = async (): Promise<{ on: number; memoryFile: boolean; off: () => Promise<number>; done: () => void }> => {
    const first = await measure(sw ? SW_BASE_GEOMETRY : DEFAULT_ROF_GEOMETRY, { skip: 2, n: 6 });
    const on = first.wu.p90;
    return { on, memoryFile: first.memory(), off: async () => { first.memoryOff(); return (first.wu = await first.rewarm({ skip: 2, n: 6 })).p90; }, done: () => first.close() };
  };
  /** The speed the plan that was chosen is based on (after corrections). */
  let planBaseMs = 0;
  const search = async (start: number, w: { skip: number; n: number }, speed?: { memoryFile: boolean; off: () => Promise<number>; fresh?: boolean }): Promise<void> => {
    let baseMs = start;
    let memoryAllowed = true; // false once the plan came from the memory-off base: only the memory-off rung
    for (let attempt = 0; attempt < 3 && !chosen; attempt++) {
      // The plan gate follows the ladder: a memory-on base that finds no plan is not "too slow" while the memory-off base does.
      const forceMem = !!init.segmemForce && segmemMode !== 'off' && !init.offline && !!speed?.memoryFile; // dev override: no speed gate on a memory file
      const relaxed = relaxedMargin(segmemMode, !!init.offline, memoryFile, forceMem); // Always on, live, memory file
      const plan = (b: number): RofGeometry | null => {
        const g = planRof((wantMs / 1000) * ML_SAMPLE_RATE, b, stages.map(costOf), meta.hop, forceMem, memoryFile, relaxed);
        if (memoryFile && g) {
          const free = planRof((wantMs / 1000) * ML_SAMPLE_RATE, b, stages.map(costOf), meta.hop, forceMem);
          if (free && free.block !== g.block) console.info(`[all-mixer ml] [segmem] plan capped frames=${free.frames}->${g.frames} block=${free.block}->${g.block} (cache + frames <= 1100)`);
        }
        return g;
      };
      const lp = await planWithLadder(!!speed?.memoryFile && memoryAllowed, true, baseMs, speed?.off, plan, segmemMode);
      if (lp.onRefused) console.info(`[all-mixer ml] [segmem] ladder on-refused stage=plan base=${baseMs.toFixed(0)}ms off-base=${lp.baseMs.toFixed(0)}ms delay=${Math.round(wantMs)}ms planned-off=${lp.g ? 1 : 0}`);
      const g = lp.g;
      if (lp.onRefused) {
        // The memory-on speed just measured is remembered under '|mem' too (the ready message carries the memory-off one under '|nomem'): the next Auto start then needs no fresh measure.
        if (speed?.fresh && !init.offline) ctx.postMessage({ type: 'speed', key: speedKeyFor(true), baseMs } satisfies MlSpeedMsg);
        baseMs = lp.baseMs;
        memoryAllowed = false;
      }
      if (!g) {
        note = `too slow for a ${Math.round(wantMs / 1000)} s delay (a step takes ${baseMs.toFixed(0)} ms for ${((BASE_FRAMES * meta.hop) / ML_SAMPLE_RATE).toFixed(1)} s of audio${stages.map((s) => `, a ${s.id} run ${s.ms.toFixed(0)} ms`).join('')})${wantMs < DELAY_RANGE[init.model].max * 1000 ? ': try a longer delay limit' : ''}`;
        break;
      }
      try {
        const r = await measure(g, w);
        const stageMs = stages.reduce((sum, s) => sum + drumRuns(g.block, s.shape.stride) * s.ms, 0);
        const passes = (): boolean => init.offline || r.wu.p95 + stageMs <= gateMs(g);
        // Ladder (docs/formal-verification/segmem-fallback): memory-on warm-up (measure ran it) -> memory off on the same session -> too slow.
        const memFile = r.memory();
        const mode = await runLadder(memFile, memoryAllowed, async (mem) => {
          if (mem) {
            const ok = (!!init.segmemForce && segmemMode !== 'off' && !init.offline) || passes(); // dev override skips the memory-on warm-up gate
            if (!ok) console.info(`[all-mixer ml] [segmem] ladder on-refused stage=warmup p95=${r.wu.p95.toFixed(1)}ms gate=${gateMs(g).toFixed(1)}ms frames=${g.frames}`);
            return ok;
          }
          if (memFile) {
            r.memoryOff();
            r.wu = await r.rewarm(w);
          }
          return passes();
        }, () => gen === myGen, segmemMode);
        if (memFile) console.info(`[all-mixer ml] [segmem] ladder mode=${mode} p95=${r.wu.p95.toFixed(1)} gate=${gateMs(g).toFixed(1)} frames=${g.frames}`);
        if (mode === 'stale') {
          r.close();
          break;
        }
        if (mode !== 'slow') {
          chosen = r;
          planBaseMs = baseMs;
          planBaseMem = segmemMode !== 'off' && memoryAllowed;
        } else {
          baseMs *= r.wu.p95 / stepMs(g.frames, baseMs);
          r.close();
        }
      } catch (e) {
        baseMs *= 1.5; // most likely out of GPU memory at this chunk length
        if (init.offline) wantMs = Math.max(DELAY_RANGE[init.model].min * 1000, wantMs * 0.6); // an export has no speed to correct: a shorter chunk instead
        note = `chunk of ${g.frames} frames failed: ${String(e)}`;
      }
    }
  };
  const remembered = rememberedStart((mem) => lookupSpeed(init.speeds, speedKeyFor(mem)), memoryFile, segmemMode); // Auto and Always on look up the memory-on speed, Always off the memory-off one
  try {
    if (!sw && (init.drums || init.guitar)) {
      const d = await loadStages(ort, init);
      if (typeof d === 'string') return unavailable(d);
      stages = d;
    }
    if (init.offline) await search(1, { skip: 0, n: 1 }); // an export is not bound to real time: plan for the longest chunk that fits the delay limit and the GPU memory
    else if (remembered) await search(remembered.start, { skip: 1, n: 8 }, remembered.off ? { memoryFile: true, off: remembered.off } : undefined);
    // Nothing remembered, or it no longer holds (another load on the GPU): measure now.
    if (!chosen) {
      note = '';
      const sp = await measureSpeed();
      try {
        await search(sp.on, { skip: 1, n: 8 }, { ...sp, fresh: true });
      } finally {
        sp.done();
      }
    }
  } catch (e) {
    return unavailable(`warm-up: ${String(e)}`);
  }
  if (gen !== myGen) return; // replaced while warming up: no result
  if (!chosen) return unavailable(segmemMode === 'on' && memoryFile ? alwaysOnCause(note, wantMs >= DELAY_RANGE[init.model].max * 1000) : note || 'too slow on this device');
  const { g, wu } = chosen;
  const geometry: MlGeometry = { ...(init.timing ? { debug: true } : {}), block: g.block, resultOffset: g.overlap + g.extra, latency: g.latency, warmupP90Ms: gateMs(g), ...(sw ? { drums: true, guitar: true, bass: true, piano: true } : {}), ...(init.drums && !sw ? { drums: true } : {}), ...(init.guitar && !sw ? { guitar: true } : {}), ...(stages.length ? { pool: poolFor(runsMs(stages), (g.block / ML_SAMPLE_RATE) * 1000) } : {}) };
  const createMs = performance.now() - t0;
  if (init.timing) console.info(`[all-mixer ml] ${id} chunk ${g.frames} frames (${((g.chunk / ML_SAMPLE_RATE)).toFixed(2)} s), block ${(g.block / ML_SAMPLE_RATE).toFixed(2)} s, overlap ${(g.overlap / ML_SAMPLE_RATE).toFixed(2)} s, delay ${(g.latency / ML_SAMPLE_RATE).toFixed(2)} s; warm-up p50 ${wu.p50.toFixed(1)} p90 ${wu.p90.toFixed(1)} p95 ${wu.p95.toFixed(1)} (gate ${geometry.warmupP90Ms.toFixed(1)}), ready after ${createMs.toFixed(0)} ms, ${adapterName}`);
  if (init.timing) ctx.postMessage({ type: 'prof', rec: { ready: 1, p50: wu.p50, p90: wu.p90, p95: wu.p95, baseMs: planBaseMs, frames: g.frames } });
  ctx.postMessage({ type: 'ready', device: 'gpu', p50: wu.p50, p90: wu.p90, p95: wu.p95, createMs, adapter: adapterName, geometry, ...(init.offline ? {} : { speed: { key: speedKeyFor(planBaseMem), baseMs: planBaseMs } }) }); // an export's plan is not a measured speed

  const vocalEngine: BlockEngine = {
    block: g.block,
    resultOffset: g.overlap,
    reset: () => chosen!.reset(),
    process: async (d) => {
      const l = d.subarray(0, g.block), r = d.subarray(g.block, 2 * g.block);
      const rmsIn = init.timing ? rms(l) : 0;
      // The analysis reads the input planes whole before the vocal stem is written over them.
      await chosen!.process(l, r);
      if (init.timing) console.info(`[all-mixer ml] vocal level ${rms(l).toFixed(4)} of input ${rmsIn.toFixed(4)}${Number.isFinite(rms(l)) ? '' : ' (NOT FINITE)'}`);
      d.copyWithin(2 * g.block, 0, 2 * g.block); // the vocal is both Vk and the A cappella
    },
  };
  const swEngine: BlockEngine = {
    block: g.block,
    resultOffset: g.overlap,
    planes: 4 + 2 * 4,
    reset: () => chosen!.reset(),
    process: async (d) => {
      const B = g.block;
      const plane = (k: number): Float32Array => d.subarray(k * B, (k + 1) * B);
      const outs: Array<readonly [Float32Array, Float32Array] | undefined> = (meta.stems ?? []).map((n) => (n in SW_PLANES ? ([plane(SW_PLANES[n as keyof typeof SW_PLANES]), plane(SW_PLANES[n as keyof typeof SW_PLANES] + 1)] as const) : undefined));
      // The input planes are read whole by the analysis before the vocal stem is written over them.
      await chosen!.processStems(plane(0), plane(1), outs);
      d.copyWithin(2 * B, 0, 2 * B); // the vocal is both Vk and the A cappella
    },
  };
  const lateGate = new LateGate(undefined, undefined, segmemMode);
  const engine = sw ? swEngine : stages.length ? withStages(vocalEngine, stages) : vocalEngine;
  serve(init.port, engine, { stallMs: init.stallMs ?? 0, stallAfterMs: init.stallAfterMs ?? 5000 }, init.timing ? new MlTiming() : null, ((g.latency - engine.resultOffset - g.block) / ML_SAMPLE_RATE) * 1000, init.offline ? undefined : (stepMs) => {
    const baseMs = slowerSpeed(planBaseMs, stepMs, geometry.warmupP90Ms);
    if (baseMs === null) return;
    // A late step with memory on: the 2nd within 10 s switches memory off for the rest of this plan (before the worklet's 3-in-10 s bypass).
    if (chosen!.memory() && lateGate.late(performance.now())) {
      chosen!.memoryOff();
      console.info(`[all-mixer ml] [segmem] switch-off reason=late-steps late=${LATE_OFF_AT} step=${stepMs.toFixed(0)}ms gate=${geometry.warmupP90Ms.toFixed(0)}ms`);
      return; // that step ran with memory on: its time is not the speed of the memory-off plan, so it is not remembered
    }
    if (init.timing) console.info(`[all-mixer ml] [leak] reason=slow step=${stepMs.toFixed(0)}ms gate=${geometry.warmupP90Ms.toFixed(0)}ms: remembering base ${planBaseMs.toFixed(0)} -> ${baseMs.toFixed(0)} ms for the next plan`);
    if (memoryFile && !chosen!.memory()) planBaseMem = false; // memory went off: the step is a memory-off speed
    planBaseMs = baseMs; // a repeat reports the corrected speed, not the old one again
    ctx.postMessage({ type: 'speed', key: speedKeyFor(planBaseMem), baseMs } satisfies MlSpeedMsg);
  });
}

const rms = (x: Float32Array): number => {
  let e = 0;
  for (let i = 0; i < x.length; i++) e += x[i] * x[i];
  return Math.sqrt(e / x.length);
};

/** The stages that are on, drums first (the order of the reply planes). A string is the reason one cannot be used. */
async function loadStages(ort: Ort, init: MlWorkerInit): Promise<Split[] | string> {
  const out: Split[] = [];
  if (init.drums) {
    const d = await loadSplit(ort, init, 'drums', init.drumsInstalled);
    if (typeof d === 'string') return d;
    out.push(d);
  }
  if (init.guitar) {
    const g = await loadSplit(ort, init, 'guitar', init.guitarInstalled);
    if (typeof g === 'string') return g;
    out.push(g);
  }
  return out;
}

/**
 * The model of a split stage from OPFS and the p90 of one run (ms): SCNet Tran Small (one fp32 graph of a fixed
 * shape) for the drums, or becruily's Mel-Band RoFormer guitar model (guitar-stage.ts) at its chunk. A string is the
 * reason it cannot be used.
 */
async function loadSplit(ort: Ort, init: MlWorkerInit, id: 'drums' | 'guitar', inst: InstalledModel | undefined): Promise<Split | string> {
  if (!inst) return `the ${MODEL_LABEL[id]} model is not downloaded`;
  if (inst.format !== MODEL_FORMAT) return `the ${MODEL_LABEL[id]} model is out of date: download it again`;
  try {
    const files = opfsFiles();
    const [onnx, metaFile] = modelFileNames(id);
    const opts = { executionProviders: ['webgpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3 } as const;
    const buf = await readModelFile(files, inst.version, onnx, inst.files[onnx]).then((x) => x.arrayBuffer());
    if (id === 'drums') {
      const session = await ort.InferenceSession.create(buf, opts);
      const run: ScnetModelFn = async (x) => {
        const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', x, [1, 4, SC_BINS, SC_FRAMES]) });
        const t = out[session.outputNames[0]];
        const data = (await t.getData()) as Float32Array;
        t.dispose();
        return data;
      };
      const noise = Float32Array.from({ length: SC_INPUT }, () => (Math.random() * 2 - 1) * 0.1);
      const wu = await warmUp(async () => void (await run(noise)), { skip: 2, n: 5 });
      return { id, run, ms: wu.p90, stage: new DrumStage(), shape: DRUM_STAGE };
    }
    const meta = JSON.parse(await readModelFile(files, inst.version, metaFile, inst.files[metaFile]).then((x) => x.text())) as RoformerMeta;
    const g = guitarGeometry();
    const stage = new GuitarStage(meta, g, { onRun: init.timing ? (ms) => console.info(`[all-mixer ml] ${id} run ${ms.toFixed(0)} ms (${(g.block / ML_SAMPLE_RATE).toFixed(1)} s block)`) : undefined });
    const frames = stage.roformer.frames;
    const session = await ort.InferenceSession.create(buf, { ...opts, freeDimensionOverrides: { frames } });
    const input = new ort.Tensor('float32', stage.roformer.x, [1, frames, stage.roformer.x.length / frames]);
    const run: ScnetModelFn = async () => {
      const out = await session.run({ [session.inputNames[0]]: input });
      const t = out[session.outputNames[0]];
      const data = (await t.getData()) as Float32Array;
      t.dispose();
      return data;
    };
    // A whole step (analyze + model + synthesize) on noise: the time does not depend on the content.
    const n = Float32Array.from({ length: g.block }, () => (Math.random() * 2 - 1) * 0.3);
    const o = new Float32Array(g.block);
    const wu = await warmUp(() => stage.roformer.process(n, n, run, o, o), { skip: 1, n: 3 }); // a long chunk takes seconds
    stage.reset();
    if (init.timing) console.info(`[all-mixer ml] ${id}: chunk ${frames} frames, block ${(g.block / ML_SAMPLE_RATE).toFixed(1)} s, run p90 ${wu.p90.toFixed(0)} ms, lag ${(stage.lag / ML_SAMPLE_RATE).toFixed(1)} s`);
    return { id, run, ms: wu.p90, stage, shape: stageShape(g) };
  } catch (e) {
    return `${id} model: ${String(e)}`;
  }
}

/** Block loop. Blocks are handled one at a time, in order; stale ones are returned unprocessed. */
export function serve(port: MessagePort, engine: BlockEngine, dbg: StallOpts, timing: MlTiming | null, slackMs = 0, onSlow?: (stepMs: number) => void): void {
  const { block } = engine;
  const planes = engine.planes ?? 4;
  const bytes = ML_HEADER_BYTES + planes * block * 4;
  const stall = makeStall(dbg); // debug flag; null when off
  let latestEpoch = -1; // newest epoch seen on the port
  let epoch = -1; // epoch the stream state belongs to
  let expected = NaN; // `start` of the next block in that epoch
  const queue: ArrayBuffer[] = [];
  let busy = false;

  const leak = (start: number, reason: string, extra = ''): void => console.info(`[all-mixer ml] [leak] t=${((start + block) / ML_SAMPLE_RATE).toFixed(2)} reason=${reason}${extra}`); // debug (timing flag) only; t = worklet position, s
  const back = (buf: ArrayBuffer, head: Float64Array, start: number): void => {
    head[1] = start;
    port.postMessage(buf, [buf]);
  };

  const pump = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    for (let buf = queue.shift(); buf; buf = queue.shift()) {
      const head = new Float64Array(buf, 0, 2);
      const data = new Float32Array(buf, ML_HEADER_BYTES, planes * block);
      const e = head[0], start = head[1];
      if (e < latestEpoch) {
        if (timing) leak(start, 'stale', ` epoch=${e} latest=${latestEpoch}`);
        back(buf, head, -1); // stale: not worth an inference
        continue;
      }
      if (e !== epoch || start !== expected) {
        if (timing && e === epoch) leak(start, 'stale', ` lost-block expected=${expected} got=${start}`);
        engine.reset(); // new stream (play, seek) or a block was lost
        epoch = e;
      }
      expected = start + block;
      const tIn = timing || onSlow ? performance.now() : 0; // the block is at the worker
      const mixRms = timing ? rms(data.subarray(0, block)) : 0; // the input plane, before the engine overwrites it
      let sent = false;
      try {
        await engine.process(data);
        if (stall) await stall();
        let leakInfo = ''; // read the block before back() transfers (detaches) its buffer
        if (timing) {
          const v = data.subarray(0, 2 * block); // Vk L, R (the vocal)
          let bad = 0;
          for (let i = 0; i < v.length; i++) if (!Number.isFinite(v[i])) bad++;
          leakInfo = `${rms(v.subarray(0, block))},${bad}`;
        }
        back(buf, head, start - engine.resultOffset);
        sent = true;
        const tBack = timing || onSlow ? performance.now() : 0;
        onSlow?.(tBack - tIn);
        const line = timing?.block(tBack - tIn, engine.misses?.() ?? 0);
        if (line) console.log(line);
        if (timing) {
          const [vr, bad] = leakInfo.split(',').map(Number), stepMs = tBack - tIn;
          leak(start, leakReason(vr, mixRms, bad, stepMs, slackMs), ` ratio=${(mixRms > 0 ? vr / mixRms : 0).toFixed(4)} nonfinite=${bad} step=${stepMs.toFixed(0)}ms slack=${slackMs.toFixed(0)}ms`);
        }
        if (engine.afterReply) {
          await engine.afterReply(); // after the reply, so MDX results never wait for it
          timing?.catchUp(performance.now() - tBack);
        }
      } catch (e) {
        if (timing) leak(start, 'exception', ` ${e instanceof Error ? e.message : String(e)}`);
        if (timing) console.warn(`[all-mixer ml] block failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
        engine.reset();
        epoch = -1;
        if (!sent) back(buf, head, -1);
      }
    }
    busy = false;
  };

  port.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
    const buf = ev.data;
    if (!isArrayBuffer(buf) || buf.byteLength !== bytes) return noteDrop('ml-worker.onmessage', buf, bytes);
    latestEpoch = Math.max(latestEpoch, new Float64Array(buf, 0, 1)[0]);
    queue.push(buf);
    void pump();
  };
  port.start();
}

interface GPUAdapterLike {
  isFallbackAdapter?: boolean;
  features?: { has(name: string): boolean };
  info?: { vendor?: string; architecture?: string; description?: string };
}

ctx.onmessage = (e) => {
  if (e.data?.type === 'init') void start(e.data);
};
