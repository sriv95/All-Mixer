// Verification helper (copy of bench_abl.mjs): DUMP=1 with 2 configs adds r[1].diff = per-step max abs mask diff and nonfinite count of config 1 vs config 0. Same CFG/args as bench_abl.mjs.
//   CFG='[{"name":"today","file":"/abs/a.onnx","kind":"plain"},{"name":"kv","file":"/abs/b.onnx","kind":"kv","lc":90,"io":"gpu"}]' node spike/segmem/bench_abl.mjs <dir> [steps=36] [out.json]
//   kind plain: input x only. kind kv: x, keep (int64) + 12 cache inputs. lc = cache length fed (0 = empty every step), io gpu = cache stays as gpu-buffer, cpu = getData round trip.
//   kv cache dtype float16 (fp16 files). Layout of the cache tensors: cfg.shape = 'bld' [60,L,512] (default) or 'bhdl' etc via cfg.dims = [60,0,512] template where 0 is Lc.
//   <dir> has x_i.f32 (from web_bench_ref.py). Time = session.run + masks getData. Output: json with per-config raw list, p50, p90, nonfinite and the first masks (masks_<name>.f32 in <dir> when DUMP=1).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dir = path.resolve(process.argv[2]);
const STEPS = +(process.argv[3] || 36);
const OUT = process.argv[4] || path.join(dir, 'abl.json');
const CFG = JSON.parse(process.env.CFG);
const DUMP = process.env.DUMP === '1';
const N = fs.readdirSync(dir).filter((f) => f.startsWith('x_')).length;
const html = `<!doctype html><meta charset=utf-8><script type=module>
import * as ort from '/node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs';
ort.env.wasm.wasmPaths = '/node_modules/onnxruntime-web/dist/';
const NL = 6, F = 7916, T = 112, KEEP = 90;
const f32 = async (u) => new Float32Array(await (await fetch(u)).arrayBuffer());
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.round(p * (s.length - 1)))]; };
window.run = async (cfgs, N, STEPS, dump) => {
  const xs = []; for (let b = 0; b < N; b++) xs.push((await f32('/d/x_' + b + '.f32')).subarray(0, T * F));
  const base = { executionProviders: ['webgpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3, freeDimensionOverrides: { frames: T } };
  const keep = new ort.Tensor('int64', BigInt64Array.from([BigInt(KEEP)]), [1]);
  const xin = (b) => new ort.Tensor('float32', xs[b % N], [1, T, F]);
  const S = [];
  for (let c = 0; c < cfgs.length; c++) {
    const cfg = cfgs[c]; const buf = await (await fetch('/m/' + c)).arrayBuffer(); const o = { ...base };
    if (cfg.kind === 'kv' && cfg.io !== 'cpu') { o.preferredOutputLocation = {}; for (let i = 0; i < NL; i++) o.preferredOutputLocation['cache_k_out_' + i] = o.preferredOutputLocation['cache_v_out_' + i] = 'gpu-buffer'; }
    const s = await ort.InferenceSession.create(buf, o);
    S.push({ cfg, s, cache: null, t: [], nonfinite: 0, first: null });
  }
  const dims = (cfg, lc) => (cfg.dims || [60, 0, 512]).map((d) => (d === 0 ? lc : d));
  const step = async (e, b, rec) => {
    const { cfg, s } = e; const feeds = { x: xin(b) };
    const lc = cfg.kind === 'kv' ? (cfg.lc ?? KEEP) : 0;
    if (cfg.kind === 'kv') {
      if (!cfg.nokeep) feeds.keep = keep;
      for (let i = 0; i < NL; i++) for (const k of ['k', 'v']) feeds['cache_' + k + '_' + i] = e.cache && lc ? e.cache[k + i] : new ort.Tensor('float16', new Uint16Array(0), dims(cfg, 0));
    }
    const t0 = performance.now(); const out = await s.run(feeds); const mt = out.masks || out[s.outputNames[0]]; const m = await mt.getData();
    if (cfg.kind === 'kv' && cfg.io === 'cpu') { const nc = {}; for (let i = 0; i < NL; i++) for (const k of ['k', 'v']) { const t = out['cache_' + k + '_out_' + i]; nc[k + i] = new ort.Tensor('float16', await t.getData(), t.dims); } e.cache = nc; }
    const dt = performance.now() - t0;
    if (cfg.kind === 'kv' && cfg.io !== 'cpu') { if (e.cache) Object.values(e.cache).forEach((c) => c.dispose?.()); const nc = {}; for (let i = 0; i < NL; i++) for (const k of ['k', 'v']) nc[k + i] = out['cache_' + k + '_out_' + i]; e.cache = nc; }
    mt.dispose?.();
    if (rec) { e.t.push(dt); for (let i = 0; i < m.length; i++) if (!Number.isFinite(m[i])) e.nonfinite++; if (dump) (e.first ||= []).push(Float32Array.from(m)); }
    return dt;
  };
  for (let w = 0; w < 4; w++) for (const e of S) await step(e, w, false);
  for (let i = 0; i < STEPS; i++) for (const e of S) await step(e, i, true);
  const st = (a) => ({ n: a.length, min: Math.min(...a), p50: pct(a, 0.5), p90: pct(a, 0.9), max: Math.max(...a) });
  const R = S.map((e) => ({ name: e.cfg.name, ...st(e.t), nonfinite: e.nonfinite, raw: e.t, first: null }));
  // per-step diff of config 1 vs config 0 computed in page (masks are too big to serialize)
  if (dump && S.length > 1) R.forEach((r, c) => { if (c) r.diff = S[c].first.map((m, k) => { let d = 0, nf = 0; const o = S[0].first[k]; for (let i = 0; i < m.length; i++) { if (!Number.isFinite(m[i]) || !Number.isFinite(o[i])) nf++; else d = Math.max(d, Math.abs(m[i] - o[i])); } return { step: k, maxdiff: d, nonfinite: nf }; }); });
  return R;
};
window.ready = true;
</script>`;
const mime = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const H = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  let p;
  if (u === '/') { res.writeHead(200, { 'Content-Type': 'text/html', ...H }).end(html); return; }
  if (u.startsWith('/m/')) p = CFG[+u.slice(3)].file;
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
const r = await page.evaluate(([c, n, s, d]) => window.run(c, n, s, d), [CFG, N, STEPS, DUMP]);
fs.writeFileSync(OUT, JSON.stringify(r));
for (const x of r) console.log(`${x.name.padEnd(14)} n ${x.n} min ${x.min.toFixed(0)} p50 ${x.p50.toFixed(0)} p90 ${x.p90.toFixed(0)} max ${x.max.toFixed(0)} nonfinite ${x.nonfinite}`);
await browser.close(); server.close();
