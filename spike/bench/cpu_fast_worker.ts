// Worker of cpu_fast.mjs: one cell (ORT bundle, EP, model files, threads, T), timing the app's own MlPipeline.
import { MlPipeline } from '../../src/ml/pipeline';
import { BINS, CTX } from '../../src/ml/stream';
import { MDX_BINS } from '../../src/ml/mdx';

self.onmessage = async (e: MessageEvent) => {
  try {
    await cell(e.data);
  } catch (err) {
    self.postMessage({ error: String((err as Error)?.stack ?? err) });
  }
};

async function cell(c: { lib: string; ep: string; mdx: string; spl: string; threads: number; T: number; steps: number; warm: number; dump: boolean; paced?: 'full' | 'mdx' }) {
  const ort = await import(`/ort/ort.${c.lib}.bundle.min.mjs`);
  ort.env.wasm.wasmPaths = '/ort/';
  ort.env.wasm.numThreads = c.threads;
  ort.env.wasm.proxy = false;
  ort.env.logLevel = 'error';
  const buf = async (u: string) => (await fetch(u)).arrayBuffer();
  const [mdxBuf, splBuf, audio] = await Promise.all([buf(`/data/${c.mdx}`), buf(`/data/${c.spl}`), buf('/data/mix.f32')]);
  const opts = { executionProviders: [c.ep], graphOptimizationLevel: 'all', logSeverityLevel: 3 };
  const t0 = performance.now();
  const mdxS = await ort.InferenceSession.create(mdxBuf, { ...opts, freeDimensionOverrides: { T: c.T } });
  const t1 = performance.now();
  const splS = await ort.InferenceSession.create(splBuf, opts);
  const t2 = performance.now();

  // Wait long enough for every Spleeter step: a step's cost is what is being measured.
  const p = new MlPipeline(undefined, 1e9, true, c.T);
  const mdxIn = new ort.Tensor('float32', p.mdx.x, [1, 4, MDX_BINS, c.T]);
  const splIn = new ort.Tensor('float32', p.spl.x, [2, 1, CTX, BINS]);
  let tMdx = 0, tSpl = 0, nSpl = 0, tFft = 0;
  const run = async (s: any, input: any) => {
    const out = await s.run({ [s.inputNames[0]]: input });
    const t = out[s.outputNames[0]];
    const d = (await t.getData()) as Float32Array; // includes the GPU readback
    t.dispose();
    return d;
  };
  const models = {
    mdx: async () => { const a = performance.now(); const d = await run(mdxS, mdxIn); tMdx += performance.now() - a; return d; },
    spleeter: async () => { const a = performance.now(); const d = await run(splS, splIn); tSpl += performance.now() - a; nSpl++; return d; },
  };
  const mdx = p.mdx as any;
  for (const k of ['analyze', 'synthesize']) {
    const f = mdx[k].bind(mdx);
    mdx[k] = (...args: unknown[]) => { const a = performance.now(); f(...args); tFft += performance.now() - a; };
  }

  const H = p.block;
  const pcm = new Float32Array(audio); // interleaved stereo
  const N = pcm.length / 2;
  const inL = new Float32Array(H), inR = new Float32Array(H);
  const out = [0, 1, 2, 3].map(() => new Float32Array(H));
  const steps: Record<string, number>[] = [];
  let pos = 0;
  // Paced (live) mode: after the warm-up, one step per block on a fixed clock; a late step starts the next one at once.
  const blockMs = H / 44.1;
  const lags: number[] = [];
  let start = 0, energy = 0;
  for (let b = 0; b < c.warm + c.steps; b++) {
    if (c.paced && b >= c.warm) {
      start ||= performance.now();
      const due = start + (b - c.warm) * blockMs;
      while (performance.now() < due) await new Promise((r) => setTimeout(r, due - performance.now()));
      lags.push(performance.now() - due);
    }
    for (let i = 0; i < H; i++, pos = (pos + 1) % N) { inL[i] = pcm[2 * pos]; inR[i] = pcm[2 * pos + 1]; }
    tMdx = tSpl = nSpl = tFft = 0;
    const a = performance.now();
    if (c.paced === 'mdx') await p.mdx.process(inL, inR, models.mdx, out[2], out[3]); // no Spleeter, no Karaoke DSP
    else {
      await p.process(inL, inR, models, out[0], out[1], out[2], out[3]);
      await p.catchUp(models.spleeter);
    }
    const total = performance.now() - a;
    if (b >= c.warm) steps.push({ total, mdx: tMdx, spl: tSpl, nSpl, fft: tFft, mdxFft: tMdx + tFft });
    if (b >= c.warm) energy += out[2].reduce((a, v) => a + v * v, 0) / H;
  }
  // Epoch ms of the paced window (its last block included), so the page's video samples can be cut to it.
  const span = c.paced ? [start, start + c.steps * blockMs].map((t) => performance.timeOrigin + t) : undefined;
  if (span) while (performance.timeOrigin + performance.now() < span[1]) await new Promise((r) => setTimeout(r, 20));

  // Fixed input (the first full segment of the clip) for the output comparison.
  let dump: { x: Float32Array; y: Float32Array; splX: Float32Array; splY: Float32Array } | undefined;
  if (c.dump) {
    p.reset();
    for (let b = 0; b < 2; b++) {
      for (let i = 0; i < H; i++) { inL[i] = pcm[2 * (b * H + i)]; inR[i] = pcm[2 * (b * H + i) + 1]; }
      p.mdx.analyze(inL, inR);
    }
    const x = p.mdx.x.slice();
    const y = (await run(mdxS, mdxIn)).slice();
    p.spl.reset();
    for (let b = 0; b < 16; b++) {
      for (let i = 0; i < 4096; i++) { inL[i] = pcm[2 * (b * 4096 + i)]; inR[i] = pcm[2 * (b * 4096 + i) + 1]; }
      p.spl.analyze(inL.subarray(0, 4096), inR.subarray(0, 4096));
    }
    const splX = p.spl.x.slice();
    const splY = (await run(splS, splIn)).slice();
    dump = { x, y, splX, splY };
  }
  const info = { crossOriginIsolated: self.crossOriginIsolated, numThreads: ort.env.wasm.numThreads, createMdxMs: t1 - t0, createSplMs: t2 - t1, block: H };
  self.postMessage({ info, steps, dump, paced: c.paced ? { blockMs, span, lags, vocalRms: Math.sqrt(energy / c.steps) } : undefined });
}
