// s2a: warm-up timing (MODE=time) and ORT-web WebGPU kernel profile (MODE=prof) of today's Duality fp16 vs K/V cached fp16, T=112 keep 90.
//   node spike/segmem/bench_prof.mjs <dir> [steps=36]       <dir> has x_i.f32 from web_bench_ref.py ref
//   MODE=prof node spike/segmem/bench_prof.mjs <dir> [steps=8]
// Session options as ml-worker.ts measure(): webgpu, graphOptimizationLevel all, freeDimensionOverrides {frames:112}, K/V cache outputs 'gpu-buffer'.
// Profiling flag: ort.env.webgpu.profiling = { mode: 'default', ondata } (onnxruntime-common env.d.ts WebGpuFlags.profiling; per-kernel GPU timestamps, needs 'timestamp-query').
// Time = session.run + masks getData, today and K/V interleaved. Prof: per-kernel ns summed per step, steady-state steps only (cache Lc=90 for K/V).
// MODE=prof: session enableProfiling + endProfiling(); ORT-web 1.30 prints the profile JSON to the console (cat Api = per-kernel GPU events, dur us; cat Node = CPU enqueue). Captured to <dir>/prof_console.log after '@@ today-end' / '@@ kv-end' markers; summarise with prof_sum.py. env.webgpu.profiling does not exist in 1.30 (keys: profilingMode, device), ondata never fires.
// Output: <dir>/bench_prof_<MODE>.json (copy per launch).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dir = path.resolve(process.argv[2]);
const MODE = process.env.MODE || 'time';
const STEPS = +(process.argv[3] || (MODE === 'prof' ? 8 : 36));
const N = fs.readdirSync(dir).filter((f) => f.startsWith('x_')).length;
const html = `<!doctype html><meta charset=utf-8><script type=module>
import * as ort from '/node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs';
ort.env.wasm.wasmPaths = '/node_modules/onnxruntime-web/dist/';
const NL = 6, F = 7916, T = 112, KEEP = 90;
const f32 = async (u) => new Float32Array(await (await fetch(u)).arrayBuffer());
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))]; };
window.run = async (N, STEPS, MODE) => {
  const out = { version: ort.env.versions?.web, mode: MODE };
  let cur = null, stray = 0; const prof = { today: [], kv: [] };
  if (MODE === 'prof') { ort.env.webgpu.profilingMode = 'default'; window.ondata = (d) => { stray++; if (cur) cur.push({ t: d.kernelType, n: d.kernelName, p: d.programName, ns: Number(d.endTime) - Number(d.startTime), i: d.inputsMetadata.map((m) => m.dataType + ':' + m.dims.join('x')).join(','), o: d.outputsMetadata.map((m) => m.dataType + ':' + m.dims.join('x')).join(',') }); }; }
  const oldBuf = await (await fetch('/old.onnx')).arrayBuffer(), kvBuf = await (await fetch('/kv.onnx')).arrayBuffer();
  const xs = []; for (let b = 0; b < N; b++) xs.push((await f32('/d/x_' + b + '.f32')).subarray(0, T * F));
  const base = { enableProfiling: MODE === 'prof', executionProviders: ['webgpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3, freeDimensionOverrides: { frames: T } };
  const polKv = {}; for (let i = 0; i < NL; i++) polKv['cache_k_out_' + i] = polKv['cache_v_out_' + i] = 'gpu-buffer';
  const sOld = await ort.InferenceSession.create(oldBuf, base);
  const sKv = await ort.InferenceSession.create(kvBuf, { ...base, preferredOutputLocation: polKv });
  if (MODE === 'prof') { out.webgpuKeys = Object.keys(ort.env.webgpu); }
  const keep = new ort.Tensor('int64', BigInt64Array.from([BigInt(KEEP)]), [1]);
  const xin = (b) => new ort.Tensor('float32', xs[b % N], [1, T, F]);
  let cacheKv = null; let nonfinite = 0;
  const stepOld = async (b, rec) => {
    cur = rec ? [] : null; const t0 = performance.now(); const o = await sOld.run({ x: xin(b) }); const t = o[sOld.outputNames[0]];
    const m = await t.getData(); const dt = performance.now() - t0; t.dispose();
    if (rec) { await new Promise((r) => setTimeout(r, 300)); console.log('@@ end'); prof.today.push({ wall: dt, k: cur }); cur = null; }
    return dt;
  };
  const stepKv = async (b, rec) => {
    const feeds = { x: xin(b), keep };
    for (let i = 0; i < NL; i++) for (const k of ['k', 'v']) feeds['cache_' + k + '_' + i] = cacheKv ? cacheKv[k + i] : new ort.Tensor('float16', new Uint16Array(0), [60, 0, 512]);
    cur = rec ? [] : null; const t0 = performance.now(); const o = await sKv.run(feeds); const m = await o.masks.getData(); const dt = performance.now() - t0;
    for (let i = 0; i < m.length; i++) if (!Number.isFinite(m[i])) nonfinite++;
    o.masks.dispose(); if (cacheKv) Object.values(cacheKv).forEach((c) => c.dispose?.());
    cacheKv = {}; for (let i = 0; i < NL; i++) for (const k of ['k', 'v']) cacheKv[k + i] = o['cache_' + k + '_out_' + i];
    if (rec) { await new Promise((r) => setTimeout(r, 300)); console.log('@@ end'); prof.kv.push({ wall: dt, k: cur, lc: cacheKv.k0.dims.join('x') }); cur = null; }
    return dt;
  };
  for (let w = 0; w < 4; w++) { await stepOld(w); await stepKv(w); }
  const tOld = [], tKv = [];
  for (let s = 0; s < STEPS; s++) {
    if (MODE === 'prof') { await stepOld(s, true); await stepKv(s, true); }
    else { tOld.push(await stepOld(s)); tKv.push(await stepKv(s)); }
  }
  const st = (a) => ({ n: a.length, min: Math.min(...a), p50: pct(a, 0.5), p90: pct(a, 0.9), max: Math.max(...a) });
  if (MODE === 'prof') { console.log('@@ today-end'); sOld.endProfiling(); await new Promise((r) => setTimeout(r, 500)); console.log('@@ kv-end'); sKv.endProfiling(); await new Promise((r) => setTimeout(r, 500)); console.log('@@ done'); }
  if (false) out.prof = prof; else out.today = st(tOld), out.kv = st(tKv), out.rawOld = tOld, out.rawKv = tKv;
  out.nonfinite = nonfinite; out.ondataCalls = stray;
  return out;
};
window.ready = true;
</script>`;
const mime = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const H = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  let p;
  if (u === '/') { res.writeHead(200, { 'Content-Type': 'text/html', ...H }).end(html); return; }
  if (u === '/old.onnx') p = path.join(repo, 'models-out/segmem/old/duality_fp16.onnx');
  else if (u === '/kv.onnx') p = path.join(repo, 'models-out/segmem/duality_segmemkv_fp16.onnx');
  else if (u.startsWith('/d/')) p = path.join(dir, path.basename(u));
  else p = path.join(repo, u);
  if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': mime[path.extname(p)] || 'application/octet-stream', 'Content-Length': fs.statSync(p).size, ...H });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ channel: 'chrome', headless: false, args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist'] });
const page = await browser.newPage();
const clog = fs.createWriteStream(path.join(dir, 'prof_console.log'));
page.on('console', (m) => { const t = m.text(); if (t.startsWith('@@') || t.startsWith('{"cat"')) clog.write(t + '\n'); else if (m.type() === 'error') console.log('[page error]', m.text().slice(0, 300)); });
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.waitForFunction('window.ready === true');
const r = await page.evaluate(([n, s, m]) => window.run(n, s, m), [N, STEPS, MODE]);
fs.writeFileSync(path.join(dir, `bench_prof_${MODE}.json`), JSON.stringify(r));
console.log('ort-web', r.version, 'nonfinite', r.nonfinite, 'webgpu env keys', r.webgpuKeys, 'ondata calls', r.ondataCalls);
if (MODE === 'time') for (const k of ['today', 'kv']) { const s = r[k]; console.log(`${k} n ${s.n} min ${s.min.toFixed(0)} p50 ${s.p50.toFixed(0)} p90 ${s.p90.toFixed(0)} max ${s.max.toFixed(0)}`); }
else console.log('profile in prof_console.log; summarise: python3 spike/segmem/prof_sum.py <dir>');
clog.end(); await browser.close(); server.close();
