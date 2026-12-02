// WebGPU step time + accuracy, today's Duality fp16 vs cached (segmem) fp16, ORT-web WebGPU in Chrome via Playwright.
//   .venv/bin/python -I spike/segmem/web_bench_ref.py ref <dir> ; node spike/segmem/web_bench.mjs <dir> [steps=36] ; .venv/bin/python -I spike/segmem/web_bench_ref.py eval <dir>
// Session options as ml-worker.ts measure(): webgpu, graphOptimizationLevel all, freeDimensionOverrides {frames: T}, cache_out_* 'gpu-buffer' (cached only).
// Time = session.run + masks getData (CPU). Modes interleaved A B A B after warm-up. Phases: T=166 keep 144 (3 s plan), T=112 keep 90 (DEFAULT_ROF_GEOMETRY, the app's baseMs).
// First 6 chained steps of the T=166 phase write the WebGPU masks gA_i / gD_i (f32) into <dir> for the eval.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dir = path.resolve(process.argv[2]);
const STEPS = +(process.argv[3] || 36);
const N = fs.readdirSync(dir).filter((f) => f.startsWith('x_')).length;
const html = `<!doctype html><meta charset=utf-8><script type=module>
import * as ort from '/node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs';
ort.env.wasm.wasmPaths = '/node_modules/onnxruntime-web/dist/';
const NL = 6, F = 7916;
const f32 = async (u) => new Float32Array(await (await fetch(u)).arrayBuffer());
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))]; };
window.run = async (N, STEPS) => {
  const out = { version: ort.env.versions?.web, phases: [] };
  const oldBuf = await (await fetch('/old.onnx')).arrayBuffer(), newBuf = await (await fetch('/new.onnx')).arrayBuffer();
  const xs = []; for (let b = 0; b < N; b++) xs.push(await f32('/d/x_' + b + '.f32'));
  for (const [T, KEEP] of [[166, 144], [112, 90]]) {
    const base = { executionProviders: ['webgpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3, freeDimensionOverrides: { frames: T } };
    const pol = {}; for (let i = 0; i < NL; i++) pol['cache_out_' + i] = 'gpu-buffer';
    const sOld = await ort.InferenceSession.create(oldBuf, base);
    const sNew = await ort.InferenceSession.create(newBuf, { ...base, preferredOutputLocation: pol });
    const keep = new ort.Tensor('int64', BigInt64Array.from([BigInt(KEEP)]), [1]);
    const xin = (b) => new ort.Tensor('float32', T === 166 ? xs[b % N] : xs[b % N].subarray(0, T * F), [1, T, F]);
    let cache = null, nonfinite = { old: 0, new: 0 };
    const stepOld = async (b, save) => {
      const t0 = performance.now(); const o = await sOld.run({ x: xin(b) }); const t = o[sOld.outputNames[0]];
      const m = await t.getData(); const dt = performance.now() - t0;
      if (save) { for (let i = 0; i < m.length; i++) if (!Number.isFinite(m[i])) nonfinite.old++; await fetch('/put/gA_' + b + '.f32', { method: 'PUT', body: new Uint8Array(m.buffer.slice(m.byteOffset, m.byteOffset + m.byteLength)) }); }
      t.dispose(); return dt;
    };
    const stepNew = async (b, save) => {
      const feeds = { x: xin(b), keep };
      for (let i = 0; i < NL; i++) feeds['cache_' + i] = cache ? cache[i] : new ort.Tensor('float32', new Float32Array(0), [60, 0, 384]);
      const t0 = performance.now(); const o = await sNew.run(feeds); const m = await o.masks.getData(); const dt = performance.now() - t0;
      if (save) { for (let i = 0; i < m.length; i++) if (!Number.isFinite(m[i])) nonfinite.new++; await fetch('/put/gD_' + b + '.f32', { method: 'PUT', body: new Uint8Array(m.buffer.slice(m.byteOffset, m.byteOffset + m.byteLength)) }); }
      o.masks.dispose(); if (cache) cache.forEach((c) => c.dispose?.());
      cache = Array.from({ length: NL }, (_, i) => o['cache_out_' + i]); return dt;
    };
    if (T === 166) { for (let b = 0; b < N; b++) { await stepOld(b, true); await stepNew(b, true); } }  // accuracy chain: chunks in order, Lc 0 -> 144
    // cached cache is in steady state here (T=166); T=112 starts at Lc=0 and gets there in the warm-up.
    for (let w = 0; w < 4; w++) { await stepOld(w); await stepNew(w); }
    const tOld = [], tNew = [], lc = [];
    for (let s = 0; s < STEPS; s++) { tOld.push(await stepOld(s)); tNew.push(await stepNew(s)); }
    const st = (a) => ({ n: a.length, min: Math.min(...a), p50: pct(a, 0.5), p90: pct(a, 0.9), p95: pct(a, 0.95), max: Math.max(...a) });
    out.phases.push({ T, keep: KEEP, cacheLc: cache[0].dims.join('x'), today: st(tOld), cached: st(tNew), nonfinite, rawOld: tOld, rawNew: tNew });
    cache.forEach((c) => c.dispose?.()); await sOld.release(); await sNew.release();
  }
  return out;
};
window.ready = true;
</script>`;
const mime = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const H = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  if (req.method === 'PUT' && u.startsWith('/put/')) { const ch = []; req.on('data', (c) => ch.push(c)); req.on('end', () => { fs.writeFileSync(path.join(dir, path.basename(u)), Buffer.concat(ch)); res.writeHead(200, H).end(); }); return; }
  let p;
  if (u === '/') { res.writeHead(200, { 'Content-Type': 'text/html', ...H }).end(html); return; }
  if (u === '/old.onnx') p = path.join(repo, 'models-out/segmem/old/duality_fp16.onnx');
  else if (u === '/new.onnx') p = path.join(repo, 'models-out/segmem/duality_segmem_fp16.onnx');
  else if (u.startsWith('/d/')) p = path.join(dir, path.basename(u));
  else p = path.join(repo, u);
  if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': mime[path.extname(p)] || 'application/octet-stream', 'Content-Length': fs.statSync(p).size, ...H });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ channel: 'chrome', headless: false, args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist'] });
const page = await browser.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('[page error]', m.text().slice(0, 300)); });
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.waitForFunction('window.ready === true');
const r = await page.evaluate(([n, s]) => window.run(n, s), [N, STEPS]);
fs.writeFileSync(path.join(dir, 'web_bench_result.json'), JSON.stringify(r));
console.log('ort-web', r.version);
for (const p of r.phases) {
  const f = (s) => `n ${s.n} min ${s.min.toFixed(0)} p50 ${s.p50.toFixed(0)} p90 ${s.p90.toFixed(0)} p95 ${s.p95.toFixed(0)} max ${s.max.toFixed(0)}`;
  console.log(`T=${p.T} keep ${p.keep} Lc_out ${p.cacheLc} nonfinite ${JSON.stringify(p.nonfinite)}\n  today  ${f(p.today)}\n  cached ${f(p.cached)}`);
}
await browser.close(); server.close();
