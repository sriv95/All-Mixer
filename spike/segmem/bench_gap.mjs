// Model-step bench for the live-vs-bench gap: today's Duality fp16 (models-out/hf/v2/duality.onnx, the file the extension serves), 112 frames, ORT-web WebGPU in a page.
// Same options as ml-worker.ts measure(): webgpu, graphOptimizationLevel all, freeDimensionOverrides {frames: 112}.
// Same timer boundary as the live profiler (ml-worker.ts run(), `model_step` in the [prof] records): t0 before session.run, t1 after `await t.getData()`.
// Records every step from step 1 (live warm-up = steps 1-8: 2 skipped + 6 timed), then STEPS more. Usage: CHANNEL=chrome|chromium node spike/segmem/bench_gap.mjs <out.json> [steps=36]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const out = path.resolve(process.argv[2]);
const STEPS = +(process.argv[3] || 36);
const html = `<!doctype html><meta charset=utf-8><script type=module>
import * as ort from '/node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs';
ort.env.wasm.wasmPaths = '/node_modules/onnxruntime-web/dist/';
ort.env.logLevel = 'error';
const T = 112, F = 7916;
window.run = async (n) => {
  const buf = await (await fetch('/model.onnx')).arrayBuffer();
  const session = await ort.InferenceSession.create(buf, { executionProviders: ['webgpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3, freeDimensionOverrides: { frames: T } });
  const x = new Float32Array(T * F); for (let i = 0; i < x.length; i++) x[i] = (Math.random() * 2 - 1) * 0.3;
  const input = new ort.Tensor('float32', x, [1, T, F]);
  const steps = [];
  for (let s = 0; s < n; s++) {
    const t0 = performance.now();
    const o = await session.run({ [session.inputNames[0]]: input });
    const t1 = performance.now();
    const t = o[session.outputNames[0]];
    const d = await t.getData();
    const t2 = performance.now();
    t.dispose();
    steps.push({ run: t1 - t0, get: t2 - t1, step: t2 - t0 });
  }
  return { version: ort.env.versions?.web, ua: navigator.userAgent, steps };
};
window.ready = true;
</script>`;
const mime = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const H = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  if (u === '/') { res.writeHead(200, { 'Content-Type': 'text/html', ...H }).end(html); return; }
  const p = u === '/model.onnx' ? path.join(repo, 'models-out/hf/v2/duality.onnx') : path.join(repo, u);
  if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': mime[path.extname(p)] || 'application/octet-stream', 'Content-Length': fs.statSync(p).size, ...H });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
// LAUNCH = JSON merged into launch options (e.g. {"ignoreDefaultArgs":true,"executablePath":"..."}); NOARGS=1 drops the extra args; ADAPTER=1 also prints adapter info.
const extra = process.env.NOARGS ? [] : ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist'];
const lo = { channel: process.env.CHANNEL || 'chrome', headless: false, args: [...extra, ...(process.env.XARGS ? process.env.XARGS.split(' ') : [])], ...JSON.parse(process.env.LAUNCH || '{}') };
if (lo.executablePath) delete lo.channel;
const browser = await chromium.launch(lo);
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.waitForFunction('window.ready === true');
if (process.env.ADAPTER) console.log('ADAPTER', JSON.stringify(await page.evaluate(async () => { const o = {}; for (const pp of [undefined, 'high-performance', 'low-power']) { const a = await navigator.gpu.requestAdapter(pp ? { powerPreference: pp } : {}); o[pp || 'default'] = a && { info: { vendor: a.info.vendor, architecture: a.info.architecture, device: a.info.device, description: a.info.description, subgroupMin: a.info.subgroupMinSize, subgroupMax: a.info.subgroupMaxSize, fallback: a.isFallbackAdapter }, features: [...a.features].sort(), limits: (() => { const l = {}; for (const k in a.limits) l[k] = a.limits[k]; return l; })() }; } return o; })));
const r = await page.evaluate((n) => window.run(n), 8 + STEPS);
fs.writeFileSync(out, JSON.stringify(r));
console.log('ort-web', r.version, r.ua);
await browser.close(); server.close();
