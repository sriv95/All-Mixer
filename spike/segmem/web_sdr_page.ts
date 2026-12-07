// Page half of web_sdr.mjs (bundled by it with `bun build`, served on the youtube origin so ml.html accepts it as parent).
// Starts the app's own ML host (MlHost: ml.html iframe + ml-worker) and chains a whole song through the app's OfflineSeparator
// (src/export/separator.ts: same block buffers as the worklet, no clock). The worker keeps the segment-memory cache between
// blocks and drops it on a new stream (epoch / start jump), so one session serves many songs.
import { MlHost } from '../../src/content/audio/ml-host';
import { OfflineSeparator } from '../../src/export/separator';
import type { FromMlWorker, MlGeometry, MlModel } from '../../src/worklet/protocol';

declare global {
  interface Window {
    sdrStart(extUrl: string, model: MlModel, delayMs: number): Promise<{ geometry: MlGeometry; adapter: string; p95: number }>;
    sdrSong(name: string, mixUrl: string, putUrl: string): Promise<{ n: number; sec: number; blocks: number; stems: string[]; nonfinite: Record<string, number>; rms: Record<string, number> }>;
  }
}

let sep: { port: MessagePort; geometry: MlGeometry } | null = null;

window.sdrStart = (extUrl, model, delayMs) =>
  new Promise((resolve, reject) => {
    // offline=true (the export's path): no speed gates, no mid-play switch-off; the plan is the longest chunk that fits delayMs (web_sdr.mjs picks the delay that gives block 63488).
    const host = new MlHost(extUrl, document, model, delayMs, false, 'auto', false, true);
    const timer = setTimeout(() => reject(new Error('ml start timeout')), 300_000);
    const port = host.start((m: FromMlWorker) => {
      clearTimeout(timer);
      if (m.type === 'unavailable') return reject(new Error('unavailable: ' + m.reason));
      if (m.type === 'ready') {
        sep = { port: port!, geometry: m.geometry! };
        resolve({ geometry: m.geometry!, adapter: m.adapter, p95: m.p95 });
      }
    });
  });

const CHUNK = 44100 * 5;

window.sdrSong = async (name, mixUrl, putUrl) => {
  if (!sep) throw new Error('not started');
  const buf = new Float32Array(await (await fetch(mixUrl)).arrayBuffer()); // planar [2, N]
  const n = buf.length / 2;
  const os = new OfflineSeparator(sep.port, sep.geometry);
  const stems: Record<string, [Float32Array, Float32Array]> = {};
  const add = (slice: NonNullable<Awaited<ReturnType<OfflineSeparator['push']>>>): void => {
    const put = (k: string, p: [Float32Array, Float32Array] | undefined): void => {
      if (!p) return;
      const o = (stems[k] ??= [new Float32Array(n), new Float32Array(n)]);
      o[0].set(p[0], slice.start);
      o[1].set(p[1], slice.start);
    };
    put('vocals', slice.vocal);
    for (const k of Object.keys(slice.parts ?? {})) put(k, slice.parts![k as keyof typeof slice.parts]);
  };
  const t0 = performance.now();
  for (let at = 0; at < n; at += CHUNK) {
    const e = Math.min(n, at + CHUNK);
    const s = await os.push(buf.slice(at, e), buf.slice(n + at, n + e));
    if (s) add(s);
  }
  const s = await os.finish();
  if (s) add(s);
  const sec = (performance.now() - t0) / 1000;
  const names = Object.keys(stems);
  const nonfinite: Record<string, number> = {}, rms: Record<string, number> = {};
  const all = new Float32Array(names.length * 2 * n);
  names.forEach((k, i) => {
    all.set(stems[k][0], (2 * i) * n);
    all.set(stems[k][1], (2 * i + 1) * n);
    let bad = 0, e = 0;
    for (const c of stems[k]) for (let j = 0; j < n; j++) Number.isFinite(c[j]) ? (e += c[j] * c[j]) : bad++;
    nonfinite[k] = bad;
    rms[k] = Math.sqrt(e / (2 * n));
  });
  await fetch(putUrl + '?names=' + names.join(','), { method: 'POST', body: all });
  void name;
  return { n, sec, blocks: Math.ceil(n / sep.geometry.block), stems: names, nonfinite, rms };
};
