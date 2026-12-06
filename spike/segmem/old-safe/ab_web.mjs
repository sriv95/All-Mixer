// A (WebGPU): mem file keep=0 + empty caches vs hf/v2 old file x-only; memory ON chained. Usage: node ab_web.mjs <abdir> (abdir/s0,s1 hold x_i, old_i, off_i, on_i .f32 from dump_ab.py)
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import os from 'node:os'; import { createRequire } from 'node:module';
const W = '/Users/sriv/Space/worktrees/All-Mixer/segmem-old-safe';
const { chromium } = createRequire(path.join(W, 'spike/package.json'))('playwright');
const dir = path.resolve(process.argv[2]); const N = 8;
const html = `<!doctype html><meta charset=utf-8><script type=module>
import * as ort from '/node_modules/onnxruntime-web/dist/ort.webgpu.min.mjs';
ort.env.wasm.wasmPaths = '/node_modules/onnxruntime-web/dist/';
const T = 166, F = 7916, NL = 6, L = [], log = (s) => L.push(s);
const f32 = async (u) => new Float32Array(await (await fetch(u)).arrayBuffer());
const cmp = (a, b) => { let m = 0, bad = 0, same = true; for (let i = 0; i < a.length; i++) { if (!Number.isFinite(a[i])) bad++; const d = Math.abs(a[i] - b[i]); if (d > m) m = d; if (a[i] !== b[i]) same = false; } return { m, bad, same }; };
window.run = async (songs) => {
  const mk = async (u, pol) => ort.InferenceSession.create(await (await fetch(u)).arrayBuffer(), { executionProviders: ['webgpu'], graphOptimizationLevel: 'all', preferredOutputLocation: pol });
  const getm = async (t) => t.location === 'cpu' ? t.data : await t.getData();
  const res = {};
  for (const s of songs) res[s] = { old: [], off: [], on: [] };
  // pass 1: old file x only
  let sess = await mk('/old.onnx'); log('old session inputs ' + sess.inputNames.join(','));
  for (const s of songs) for (let b = 0; b < ${N}; b++) { const x = await f32('/d/' + s + '/x_' + b + '.f32'); const o = await sess.run({ x: new ort.Tensor('float32', x, [1, T, F]) }); res[s].old.push(new Float32Array(await getm(o.masks))); }
  await sess.release(); sess = null;
  // pass 2: mem file
  const pol = {}; for (let i = 0; i < NL; i++) pol['cache_k_out_' + i] = pol['cache_v_out_' + i] = 'gpu-buffer';
  sess = await mk('/mem.onnx', pol); log('mem session inputs ' + sess.inputNames.join(','));
  const empty = () => { const c = []; for (let i = 0; i < NL; i++) for (const n of ['k', 'v']) c.push(new ort.Tensor('float16', new Uint16Array(0), [60, 0, 512])); return c; };
  const names = (i) => ['cache_k_' + i, 'cache_v_' + i];
  for (const s of songs) {
    // memory off: keep 0 + empty caches every chunk
    for (let b = 0; b < ${N}; b++) { const x = await f32('/d/' + s + '/x_' + b + '.f32'); const f = { x: new ort.Tensor('float32', x, [1, T, F]), keep: new ort.Tensor('int64', BigInt64Array.from([0n]), [1]) }; const c = empty(); for (let i = 0; i < NL; i++) { f['cache_k_' + i] = c[2 * i]; f['cache_v_' + i] = c[2 * i + 1]; } const o = await sess.run(f); res[s].off.push(new Float32Array(await getm(o.masks))); for (let i = 0; i < NL; i++) { o['cache_k_out_' + i].dispose?.(); o['cache_v_out_' + i].dispose?.(); } }
    // memory on: chained caches, keep 0 on chunk 0 then 144
    let cache = empty();
    for (let b = 0; b < ${N}; b++) { const x = await f32('/d/' + s + '/x_' + b + '.f32'); const f = { x: new ort.Tensor('float32', x, [1, T, F]), keep: new ort.Tensor('int64', BigInt64Array.from([b ? 144n : 0n]), [1]) }; for (let i = 0; i < NL; i++) { f['cache_k_' + i] = cache[2 * i]; f['cache_v_' + i] = cache[2 * i + 1]; } const o = await sess.run(f); res[s].on.push(new Float32Array(await getm(o.masks))); for (const c of cache) c.dispose?.(); cache = []; for (let i = 0; i < NL; i++) cache.push(o['cache_k_out_' + i], o['cache_v_out_' + i]); if (b == 1) log(s + ' on cache dims ' + cache[0].dims.join('x') + ' ' + cache[0].type + ' ' + cache[0].location); }
    for (const c of cache) c.dispose?.();
  }
  await sess.release();
  for (const s of songs) {
    let wOffOld = { m: 0, same: true, bad: 0 }, wOffCpuOff = { m: 0, same: true }, wOldCpuOld = { m: 0, same: true }, onOff = { m: 0, same: true, bad: 0 }, onCpuOn = { m: 0, bad: 0 };
    for (let b = 0; b < ${N}; b++) {
      const co = await f32('/d/' + s + '/off_' + b + '.f32'), cold = await f32('/d/' + s + '/old_' + b + '.f32'), con = await f32('/d/' + s + '/on_' + b + '.f32');
      const r = res[s]; const a = cmp(r.off[b], r.old[b]); wOffOld.m = Math.max(wOffOld.m, a.m); wOffOld.same &&= a.same; wOffOld.bad += a.bad;
      const c1 = cmp(r.off[b], co); wOffCpuOff.m = Math.max(wOffCpuOff.m, c1.m); wOffCpuOff.same &&= c1.same;
      const c2 = cmp(r.old[b], cold); wOldCpuOld.m = Math.max(wOldCpuOld.m, c2.m); wOldCpuOld.same &&= c2.same;
      const c3 = cmp(r.on[b], r.off[b]); onOff.m = Math.max(onOff.m, c3.m); onOff.same &&= c3.same; onOff.bad += c3.bad;
      const c4 = cmp(r.on[b], con); onCpuOn.m = Math.max(onCpuOn.m, c4.m); onCpuOn.bad += c4.bad;
      if (b == 0) { log(s + ' chunk0 on-vs-off (keep 0 both) maxabs ' + cmp(r.on[0], r.off[0]).m); }
    }
    log(s + ' WEBGPU memfile(keep0,empty) vs old: ' + JSON.stringify(wOffOld) + ' | web-old vs cpu-old ' + JSON.stringify(wOldCpuOld) + ' | web-off vs cpu-off ' + JSON.stringify(wOffCpuOff) + ' | web-ON vs web-off ' + JSON.stringify(onOff) + ' | web-ON vs cpu-ON ' + JSON.stringify(onCpuOn));
  }
  return L;
};
window.ready = true;
</script>`;
const mime = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const H = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]); let p;
  if (u === '/') { res.writeHead(200, { 'Content-Type': 'text/html', ...H }).end(html); return; }
  if (u === '/old.onnx') p = W + '/models-out/hf/v2/duality.onnx'; else if (u === '/mem.onnx') p = W + '/models-out/duality-mem.onnx';
  else if (u.startsWith('/d/')) p = path.join(dir, u.slice(3)); else p = path.join(W, u);
  if (!p.startsWith(W) && !p.startsWith(dir) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': mime[path.extname(p)] || 'application/octet-stream', 'Content-Length': fs.statSync(p).size, ...H }); fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const EXE = path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
const browser = await chromium.launch({ executablePath: EXE, headless: false, args: ['--enable-unsafe-webgpu', '--enable-features=Vulkan,WebGPU', '--enable-webgpu-developer-features', '--ignore-gpu-blocklist'] });
const page = await browser.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.log('[page error]', m.text().slice(0, 300)); });
page.on('pageerror', (e) => console.log('[pageerror]', String(e).slice(0, 300)));
await page.goto(`http://127.0.0.1:${server.address().port}/`); await page.waitForFunction('window.ready === true');
try { console.log((await page.evaluate((s) => window.run(s), ['s0', 's1'])).join('\n')); } catch (e) { console.log('RUN FAIL', String(e).slice(0, 500)); }
await browser.close(); server.close();
