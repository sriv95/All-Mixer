// Generic functional smoke of a *_segmemkv_fp16.onnx (deux, sw, ...) in ORT-web WebGPU (Chrome for Testing via Playwright).
//   .venv/bin/python -I spike/segmem/parity_segmem_onnx.py --model deux|sw --chunks 6 --dump <dir>
//   node spike/segmem/web_smoke_kv.mjs <dir> [refprefix=mf]   (EXE overrides the browser)
// <dir> holds meta.json (model file, T, F, keep, nl, nb), x_i.f32, and reference masks <refprefix>_i.f32
// (m = fp32 ONNX from the dump, mf = CPU ORT fp16 chained, made by cpu16_ref.py). meta.mem === false: plain model with only input x
// (shipped deux.onnx / sw.onnx, see cpu16_ref.py --plain). Prints max, p99.9 and mean abs mask diff. Not a benchmark.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dir = path.resolve(process.argv[2]);
const REF = process.argv[3] || 'mf';
const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json')));
const N = fs.readdirSync(dir).filter((f) => f.startsWith('x_')).length;
const html = `<!doctype html><meta charset=utf-8><script type=module>
const META = ${JSON.stringify(meta)};
import * as ort from '/node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs';
ort.env.wasm.wasmPaths = '/node_modules/onnxruntime-web/dist/';
// KV model (post-projection K/V, fp16 cache I/O). Cache order: k0 v0 k1 v1 ...
// ref m_i.f32 here = torch mode D fp32 (mD_i.f32 from web_bench_ref.py ref).
const { T, F, keep: KEEP, nl: NL, nb: NB } = META, L = [];
const log = (s) => { L.push(s); };
const f32 = async (u) => new Float32Array(await (await fetch(u)).arrayBuffer());
window.run = async (N, REF) => {
  let sess;
  try {
    const pol = {}; for (let i = 0; i < NL; i++) pol['cache_k_out_' + i] = pol['cache_v_out_' + i] = 'gpu-buffer';
    sess = await ort.InferenceSession.create(await (await fetch('/model.onnx')).arrayBuffer(), { executionProviders: ['webgpu'], graphOptimizationLevel: 'all', preferredOutputLocation: META.mem === false ? {} : pol });
    log('1 PASS session loaded; inputs ' + sess.inputNames.join(',') + ' outputs ' + sess.outputNames.join(','));
  } catch (e) { log('1 FAIL ' + e); return L; }
  const keep = new ort.Tensor('int64', BigInt64Array.from([BigInt(KEEP)]), [1]);
  let cache = []; for (let i = 0; i < (META.mem === false ? 0 : NL); i++) for (const n of ['k', 'v']) cache.push(new ort.Tensor('float16', new Uint16Array(0), [NB, 0, 512]));
  const all = []; let nan = 0, maxd = 0, sumd = 0, cnt = 0; const times = [];
  for (let b = 0; b < N; b++) {
    const x = await f32('/d/x_' + b + '.f32'), ref = await f32('/d/' + REF + '_' + b + '.f32');
    const feeds = META.mem === false ? { x: new ort.Tensor('float32', x, [1, T, F]) } : { x: new ort.Tensor('float32', x, [1, T, F]), keep };
    for (let i = 0; i < (META.mem === false ? 0 : NL); i++) { feeds['cache_k_' + i] = cache[2 * i]; feeds['cache_v_' + i] = cache[2 * i + 1]; }
    let out; const t0 = performance.now();
    try { out = await sess.run(feeds); } catch (e) { log((b == 0 ? '2/3 FAIL step0 (Lc=0, keep int64) ' : '4/5 FAIL chained step ' + b + ' ') + e); return L; }
    const masks = out.masks.location === 'cpu' ? out.masks.data : await out.masks.getData();
    times.push(performance.now() - t0);
    if (b == 0) log('2 PASS Lc=0 empty cache ran; 3 PASS keep int64 accepted');
    const locs = []; const nc = [];
    for (let i = 0; i < (META.mem === false ? 0 : NL); i++) { for (const n of ['cache_k_out_' + i, 'cache_v_out_' + i]) { const t = out[n]; nc.push(t); if (b < 2) locs.push(t.type + '/' + t.location + ':' + t.dims.join('x')); } }
    if (b < 2) log('  step ' + b + ' cache_out ' + locs.join(' '));
    let cn = 0;  // non-finite fp16 in cache outputs (Uint16Array: exponent bits all ones; Float16Array: isFinite)
    for (const t of nc) { const u = await t.getData(); for (let i = 0; i < u.length; i++) if (u instanceof Uint16Array ? (u[i] & 0x7c00) === 0x7c00 : !Number.isFinite(u[i])) cn++; }
    nan += cn; log('  step ' + b + ' cache_out nonfinite ' + cn);
    for (const c of cache) c.dispose?.();  // old cache (CPU empty tensors: no-op dispose)
    cache = nc;
    let bn = 0, bd = 0;
    for (let i = 0; i < masks.length; i++) { const v = masks[i]; if (!Number.isFinite(v)) { bn++; continue; } const d = Math.abs(v - ref[i]); if (d > bd) bd = d; all.push(d); sumd += d; cnt++; }
    nan += bn; maxd = Math.max(maxd, bd);
    log('  step ' + b + ' nonfinite ' + bn + ' maxdiff vs ref '+REF+' ' + bd.toExponential(2) + ' ms ' + times[b].toFixed(0));
  }
  log('4 PASS ' + N + ' chained steps, gpu-buffer cache fed back, old disposed');
  const sa = Float32Array.from(all).sort(); log('5b p99.9 ' + sa[Math.floor(sa.length * 0.999)].toExponential(3) + ' of ' + sa.length + ' values');
  log('5 nonfinite total ' + nan + ' maxabs diff ' + maxd.toExponential(3) + ' meandiff ' + (sumd / cnt).toExponential(2));
  return L;
};
window.ready = true;
</script>`;
const mime = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  let p;
  if (u === '/') { res.writeHead(200, { 'Content-Type': 'text/html', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' }).end(html); return; }
  if (u === '/model.onnx') p = meta.file;
  else if (u.startsWith('/d/')) p = path.join(dir, path.basename(u));
  else p = path.join(repo, u);
  if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': mime[path.extname(p)] || 'application/octet-stream', 'Content-Length': fs.statSync(p).size, 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const EXE = process.env.EXE || path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const browser = await chromium.launch({ executablePath: EXE, headless: false, args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist'] });
const page = await browser.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('[page error]', m.text().slice(0, 300)); });
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
await page.goto(`http://127.0.0.1:${server.address().port}/`);
await page.waitForFunction('window.ready === true');
const lines = await page.evaluate(([n, r]) => window.run(n, r), [N, REF]);
console.log(lines.join('\n'));
console.log('chrome ' + browser.version());
console.log('adapter ' + JSON.stringify(await page.evaluate(async () => { const a = await navigator.gpu.requestAdapter(); const i = a.info || {}; return { vendor: i.vendor, arch: i.architecture, desc: i.description, f16: a.features.has('shader-f16') }; })));
await browser.close(); server.close();
