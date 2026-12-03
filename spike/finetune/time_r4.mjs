// Copy of chore/long-chunk-eval spike/duality/time_plans.mjs:40 method for r4: node spike/finetune/time_r4.mjs <out.json> <model.onnx> [runs]; mdx at 64/96 frames only.
// Writes the step p50/p90 of mdx.onnx at 64/96 frames and kara2.onnx (fp32) at 228 frames. Plans are added by time_plans.ts (bun).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [out, modelPath, runs = '30'] = process.argv.slice(2);
const mime = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]); const p = u === '/r4model.onnx' ? modelPath : path.join(root, u);
  if (!(p === modelPath || p.startsWith(root)) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': mime[path.extname(p)] || 'application/octet-stream', 'Content-Length': fs.statSync(p).size, 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ channel: 'chrome', headless: false, args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist'] });
const page = await browser.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('[page error]', m.text().slice(0, 300)); });
await page.goto(`http://127.0.0.1:${server.address().port}/ml/bench.html`);
await page.waitForFunction('window.ready === true');
const gpu = await page.evaluate(() => window.gpuInfo());
const jobs = [['mdx_r4', 'r4model.onnx', [1, 4, 2048, 64]], ['mdx_r4', 'r4model.onnx', [1, 4, 2048, 96]]];
const res = { gpu, runs: +runs, steps: [] };
for (const [model, file, shape] of jobs) {
  let r;
  try { r = await page.evaluate(async ({ url, shape, runs }) => {
    const ort = await import('/node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs');
    ort.env.wasm.wasmPaths = '/node_modules/onnxruntime-web/dist/';
    const sess = await ort.InferenceSession.create(await (await fetch(url)).arrayBuffer(), { executionProviders: ['webgpu'], graphOptimizationLevel: 'all' });
    const d = new Float32Array(shape.reduce((a, b) => a * b, 1)).map(() => Math.random() * 2 - 1);
    const feeds = { [sess.inputNames[0]]: new ort.Tensor('float32', d, shape) };
    const once = async () => { const t = performance.now(); const o = await sess.run(feeds); await o[sess.outputNames[0]].getData(); return performance.now() - t; };
    await once(); await once();
    const ts = []; for (let i = 0; i < runs; i++) ts.push(await once());
    await sess.release();
    ts.sort((a, b) => a - b);
    const q = (p) => ts[Math.min(ts.length - 1, Math.ceil(p * ts.length) - 1)];
    return { p50: q(0.5), p90: q(0.9), min: ts[0], max: ts[ts.length - 1] };
  }, { url: '/' + file, shape, runs: +runs }); } catch (e) { r = { error: String(e.message).slice(0, 300) }; }
  console.log(model, JSON.stringify(shape), JSON.stringify(r));
  res.steps.push({ model, shape, ...r });
}
fs.writeFileSync(out, JSON.stringify(res, null, 1));
await browser.close(); server.close();
