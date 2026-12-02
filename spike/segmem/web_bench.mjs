// 3-way: today fp16 (A), layer-input cached fp16 (B, segmem), K/V cached fp16 with f16 cache I/O (C, segmemkv). Writes gA_i (today) and gD_i (KV) masks for the eval.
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
const LAYERIN = process.env.LAYERIN === '1'; // layer-input model (B) is timed only when LAYERIN=1; default is today vs K/V cached
const N = fs.readdirSync(dir).filter((f) => f.startsWith('x_')).length;
const html = `<!doctype html><meta charset=utf-8><script type=module>
import * as ort from '/node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs';
ort.env.wasm.wasmPaths = '/node_modules/onnxruntime-web/dist/';
const NL = 6, F = 7916;
const f32 = async (u) => new Float32Array(await (await fetch(u)).arrayBuffer());
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))]; };
window.run = async (N, STEPS, LAYERIN) => {
  const out = { version: ort.env.versions?.web, phases: [] };
  const oldBuf = await (await fetch('/old.onnx')).arrayBuffer(), newBuf = await (await fetch('/new.onnx')).arrayBuffer(), kvBuf = await (await fetch('/kv.onnx')).arrayBuffer();
  const xs = []; for (let b = 0; b < N; b++) xs.push(await f32('/d/x_' + b + '.f32'));
  const nfin = (m) => { let n = 0; for (let i = 0; i < m.length; i++) if (!Number.isFinite(m[i])) n++; return n; };
  const put = (name, m) => fetch('/put/' + name, { method: 'PUT', body: new Uint8Array(m.buffer.slice(m.byteOffset, m.byteOffset + m.byteLength)) });
  for (const [T, KEEP] of [[166, 144], [112, 90]]) {
    const base = { executionProviders: ['webgpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3, freeDimensionOverrides: { frames: T } };
    const pol = {}; for (let i = 0; i < NL; i++) pol['cache_out_' + i] = 'gpu-buffer';
    const polKv = {}; for (let i = 0; i < NL; i++) polKv['cache_k_out_' + i] = polKv['cache_v_out_' + i] = 'gpu-buffer';
    const sOld = await ort.InferenceSession.create(oldBuf, base);
    const sNew = LAYERIN ? await ort.InferenceSession.create(newBuf, { ...base, preferredOutputLocation: pol }) : null;
    const sKv = await ort.InferenceSession.create(kvBuf, { ...base, preferredOutputLocation: polKv });
    const keep = new ort.Tensor('int64', BigInt64Array.from([BigInt(KEEP)]), [1]);
    const xin = (b) => new ort.Tensor('float32', T === 166 ? xs[b % N] : xs[b % N].subarray(0, T * F), [1, T, F]);
    let cache = null, cacheKv = null; const nonfinite = { old: 0, layerin: 0, kv: 0 };
    const stepOld = async (b, save) => {
      const t0 = performance.now(); const o = await sOld.run({ x: xin(b) }); const t = o[sOld.outputNames[0]];
      const m = await t.getData(); const dt = performance.now() - t0;
      if (save) { nonfinite.old += nfin(m); await put('gA_' + b + '.f32', m); }
      t.dispose(); return dt;
    };
    const stepNew = async (b) => {
      const feeds = { x: xin(b), keep };
      for (let i = 0; i < NL; i++) feeds['cache_' + i] = cache ? cache[i] : new ort.Tensor('float32', new Float32Array(0), [60, 0, 384]);
      const t0 = performance.now(); const o = await sNew.run(feeds); const m = await o.masks.getData(); const dt = performance.now() - t0;
      o.masks.dispose(); if (cache) cache.forEach((c) => c.dispose?.());
      cache = Array.from({ length: NL }, (_, i) => o['cache_out_' + i]); return dt;
    };
    const stepKv = async (b, save) => {
      const feeds = { x: xin(b), keep };
      for (let i = 0; i < NL; i++) for (const k of ['k', 'v']) feeds['cache_' + k + '_' + i] = cacheKv ? cacheKv[k + i] : new ort.Tensor('float16', new Uint16Array(0), [60, 0, 512]);
      const t0 = performance.now(); const o = await sKv.run(feeds); const m = await o.masks.getData(); const dt = performance.now() - t0;
      if (save) { nonfinite.kv += nfin(m); await put('gD_' + b + '.f32', m); }
      o.masks.dispose(); if (cacheKv) Object.values(cacheKv).forEach((c) => c.dispose?.());
      cacheKv = {}; for (let i = 0; i < NL; i++) for (const k of ['k', 'v']) cacheKv[k + i] = o['cache_' + k + '_out_' + i]; return dt;
    };
    // accuracy chain at T=166: chunks in order, Lc 0 -> 144 (old + KV saved; layer-input chain just runs)
    if (T === 166) { for (let b = 0; b < N; b++) { await stepOld(b, true); await stepKv(b, true); if (LAYERIN) await stepNew(b); } }
    for (let w = 0; w < 4; w++) { await stepOld(w); if (LAYERIN) await stepNew(w); await stepKv(w); }
    const tOld = [], tNew = [], tKv = [];
    for (let s = 0; s < STEPS; s++) { tOld.push(await stepOld(s)); if (LAYERIN) tNew.push(await stepNew(s)); tKv.push(await stepKv(s)); }
    const st = (a) => ({ n: a.length, min: Math.min(...a), p50: pct(a, 0.5), p90: pct(a, 0.9), p95: pct(a, 0.95), max: Math.max(...a) });
    out.phases.push({ T, keep: KEEP, cacheLc: cacheKv.k0.dims.join('x'), today: st(tOld), layerin: LAYERIN ? st(tNew) : null, kv: st(tKv), nonfinite, rawOld: tOld, rawNew: LAYERIN ? tNew : null, rawKv: tKv });
    Object.values(cacheKv).forEach((c) => c.dispose?.()); cache?.forEach((c) => c.dispose?.());
    await sOld.release(); await sNew?.release(); await sKv.release();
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
  else if (u === '/kv.onnx') p = path.join(repo, 'models-out/segmem/duality_segmemkv_fp16.onnx');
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
const r = await page.evaluate(([n, s]) => window.run(n, s), [N, STEPS, LAYERIN]);
fs.writeFileSync(path.join(dir, 'web_bench_result.json'), JSON.stringify(r));
console.log('ort-web', r.version);
for (const p of r.phases) {
  const f = (s) => `n ${s.n} min ${s.min.toFixed(0)} p50 ${s.p50.toFixed(0)} p90 ${s.p90.toFixed(0)} p95 ${s.p95.toFixed(0)} max ${s.max.toFixed(0)}`;
  console.log(`T=${p.T} keep ${p.keep} Lc_out ${p.cacheLc} nonfinite ${JSON.stringify(p.nonfinite)}\n  today  ${f(p.today)}${p.layerin ? `\n  layerin ${f(p.layerin)}` : ''}\n  kv     ${f(p.kv)}`);
}
await browser.close(); server.close();
