// Markdown tables for CPU_FAST.md from cpu_fast_results.json and cpu_fast_probe.json: `bun spike/bench/cpu_fast_report.ts`
// Planner rows call the app's own planMdx / mdxGeometry with the measured times.
import { readFileSync } from 'node:fs';
import { mdxGeometry, planMdx } from '../../src/ml/mdx-plan';
import { ML_SLACK_SAMPLES, ML_WARMUP_P90_MS } from '../../src/worklet/protocol';

const read = (f: string) => JSON.parse(readFileSync(new URL(f, import.meta.url), 'utf8'));
const res = read('./cpu_fast_results.json'), probe = read('./cpu_fast_probe.json');
const Ts = [64, 96, 128, 256], threads = [1, 2, 4, 8];
const blockMs = (T: number) => mdxGeometry(T, 0).block / 44.1;
const s = (samples: number) => (samples / 44100).toFixed(2);
const f = (v: number) => v.toFixed(0);
const table = (head: string[], rows: (string | number)[][]) => console.log([`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n') + '\n');
const rows: [string, string][] = [['WebGPU fp32', 'webgpu/t1'], ['WebGPU fp16 (shipped)', 'fp16/t1'], ...threads.map((t) => [`wasm ${t} thread${t > 1 ? 's' : ''}`, `wasm/t${t}`] as [string, string])];
const c = (k: string, T: number) => res.cells[`${k}/T${T}`];
const head = ['backend', ...Ts.map((T) => `T=${T} (${(blockMs(T) / 1000).toFixed(2)} s)`)];

console.log("### Real-time factor, p50: today's path / MDX+FFT only\n");
table(head, rows.map(([n, k]) => [n, ...Ts.map((T) => `${(c(k, T).stats.total.p50 / blockMs(T)).toFixed(2)} / ${(c(k, T).stats.mdxFft.p50 / blockMs(T)).toFixed(2)}`)]));
console.log("### Step time, ms, p50 (p90): today's path / MDX+FFT only\n");
table(head, rows.map(([n, k]) => [n, ...Ts.map((T) => { const x = c(k, T).stats; return `${f(x.total.p50)} (${f(x.total.p90)}) / ${f(x.mdxFft.p50)} (${f(x.mdxFft.p90)})`; })]));
console.log('### Parts of one step at T=128, ms p50\n');
table(['backend', 'MDX model', 'MDX STFT+iSTFT', 'Spleeter model', 'Spleeter STFT + karaoke DSP (rest)', 'FFT share (STFT+iSTFT / total)'], rows.map(([n, k]) => {
  const x = c(k, 128), rest = x.steps.map((p: any) => p.total - p.mdxFft - p.spl).sort((a: number, b: number) => a - b)[Math.floor(x.steps.length / 2)];
  return [n, f(x.stats.mdx.p50), f(x.stats.fft.p50), f(x.stats.spl.p50), f(rest), `${((100 * x.stats.fft.p50) / x.stats.total.p50).toFixed(1)} %`];
}));
console.log('### Peak RSS and session load, T=128\n');
table(['backend', 'renderer MB', 'GPU process MB', 'MDX session ms', 'Spleeter session ms', 'steps', 'load avg before / after'], rows.map(([n, k]) => { const x = c(k, 128); return [n, f(x.peakMB.renderer), f(x.peakMB.gpu), f(x.createMdxMs), f(x.createSplMs), x.n, x.load.map((l: number) => l.toFixed(1)).join(' / ')]; }));
const b = res.cells['bundle/t4/T128'];
console.log(`wasm EP of the \`/webgpu\` bundle, 4 threads, T=128: total p50 ${f(b.stats.total.p50)} ms (plain \`/wasm\` bundle: ${f(c('wasm/t4', 128).stats.total.p50)} ms).\n`);

console.log('### Output match on the same input (max absolute difference / SDR dB)\n');
table(['T', 'model', ...Object.keys(res.output.T64.mdx)], Object.entries<any>(res.output).flatMap(([T, o]) => ['mdx', 'spleeter'].map((m) => [T.slice(1), m, ...Object.values<any>(o[m]).map((d) => `${d.maxAbs.toExponential(1)} / ${d.sdrDb.toFixed(0)}`)])));
console.log('### Native ORT CPU fp32, MDX model only (no FFT, no Spleeter)\n');
table(['T', 'p50 ms', 'p90 ms', 'RTF p50', 'ORT', 'load avg'], Object.entries<any>(res.output).map(([T, o]) => [T.slice(1), f(o.mdxMs.p50), f(o.mdxMs.p90), (o.mdxMs.p50 / blockMs(Number(T.slice(1)))).toFixed(2), o.ort, o.load.toFixed(1)]));

console.log(`### Planner (\`planMdx\`, fed the measured p90 of MDX+FFT at T=64)\n\nThe default segment's warm-up gate is ${ML_WARMUP_P90_MS.toFixed(0)} ms.\n`);
table(['threads', 'delay limit', 'planned T', 'real delay s', 'block ms', "step p90, today's path", 'fits', 'step p90, MDX+FFT', 'fits'], threads.flatMap((t) => [2, 3, 4].map((d) => {
  const plan = planMdx(d * 44100, c(`wasm/t${t}`, 64).stats.mdxFft.p90);
  if (!plan) return [t, `${d} s`, 'none', '-', '-', '-', '-', '-', '-'];
  const x = c(`wasm/t${t}`, plan.frames).stats, B = blockMs(plan.frames);
  const fits = (v: number) => (v < B ? 'yes' : 'no');
  return [t, `${d} s`, plan.frames, s(plan.geometry.latency), f(B), f(x.total.p90), fits(x.total.p90), f(x.mdxFft.p90), fits(x.mdxFft.p90)];
})));

console.log('### Smallest delay per segment: step shorter than its block, slack 1.5 x measured p90\n');
table(['threads', 'path', ...Ts.map((T) => `T=${T}`)], threads.flatMap((t) => (['total', 'mdxFft'] as const).map((k) => [t, k === 'total' ? 'today' : 'MDX+FFT', ...Ts.map((T) => {
  const p90 = c(`wasm/t${t}`, T).stats[k].p90;
  return p90 >= blockMs(T) ? 'never (step > block)' : `${s(mdxGeometry(T, Math.max(ML_SLACK_SAMPLES, Math.ceil(1.5 * p90 * 44.1 / 128) * 128)).latency)} s`;
})])));

console.log(`### Extension probe, Chrome ${probe.chrome}\n`);
table(['manifest', 'context', 'crossOriginIsolated', 'typeof SharedArrayBuffer', 'shared Memory created', 'posted to worker', '4-thread T=128 step p50 / p90 ms'], Object.entries<any>(probe.variants).flatMap(([n, v]) => ([['YouTube iframe', v.youtubeIframe, v.iframeCell], ['offscreen', v.offscreen, v.offscreenCell]] as const).map(([ctx, p, cell]) => [n, ctx, String(p.crossOriginIsolated), p.SharedArrayBuffer, p.create, p.post, cell?.stats ? `${f(cell.stats.total.p50)} / ${f(cell.stats.total.p90)}` : '-'])));
table(['manifest', 'block samples', 'round trips', 'p50 ms', 'p90 ms', 'BroadcastChannel iframe to offscreen'], Object.entries<any>(probe.variants).map(([n, v]) => [n, v.roundtrip.block, v.roundtrip.n, v.roundtrip.p50.toFixed(1), v.roundtrip.p90.toFixed(1), v.roundtrip.broadcastChannelReaches ? 'reaches' : 'no']));
console.log(`Run of ${res.meta.date}: ${res.meta.chip}, ${res.meta.cores} cores, ${res.meta.memGB} GB, Chrome ${res.meta.chrome}, onnxruntime-web ${res.meta.ort}, ${res.meta.audioS.toFixed(0)} s of audio.\n\nModel sha256: ${Object.entries<string>(res.meta.sha).map(([k, v]) => `${k} \`${v.slice(0, 16)}\``).join(', ')}.`);
