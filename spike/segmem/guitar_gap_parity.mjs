// Real GuitarStage (src/ml/guitar-stage.ts, bundled with `bun build`) with models-out/guitar.onnx on WebGPU in Chrome, for guitar_gap_parity.py.
// Usage: node spike/segmem/guitar_gap_parity.mjs <dir>: reads <dir>/in.f32 (L then R), writes <dir>/js.f32 (the stage's guitar of the ready samples, L then R)
// and <dir>/js_x.f32, js_m.f32 (model input and fp16 masks of every run, for guitar_gap_identity.py).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dir = path.resolve(process.argv[2]);
const { chromium } = await import(path.join(root, 'spike/node_modules/playwright/index.mjs'));
execFileSync('bun', ['build', path.join(root, 'src/ml/guitar-stage.ts'), '--outfile', path.join(dir, 'stage.js'), '--target=browser'], { stdio: 'ignore' });
const ort = path.join(root, 'spike/node_modules/onnxruntime-web/dist');
const files = { '/stage.js': path.join(dir, 'stage.js'), '/in.f32': path.join(dir, 'in.f32'), '/m.onnx': path.join(root, 'models-out/guitar.onnx'), '/meta.json': path.join(root, 'models-out/guitar-meta.json') };
const mime = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (req.method === 'POST' && (u === '/js_x.f32' || u === '/js_m.f32')) { req.pipe(fs.createWriteStream(path.join(dir, u))).on('finish', () => res.writeHead(200).end()); return; }
  const p = u.startsWith('/ort/') ? path.join(ort, path.basename(u)) : files[u];
  const head = { 'Content-Type': mime[path.extname(u)] || (u === '/' ? 'text/html' : 'application/octet-stream'), 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
  if (u === '/') { res.writeHead(200, head).end('<!doctype html>'); return; }
  if (!p || !fs.existsSync(p)) { res.writeHead(404).end(); return; }
  res.writeHead(200, head);
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch({ channel: 'chrome', headless: false, args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage();
  page.on('console', (m) => m.type() === 'error' && console.log('[page error]', m.text().slice(0, 200)));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const r = await page.evaluate(async () => {
    const { InferenceSession, Tensor, env } = await import('/ort/ort.webgpu.min.mjs');
    const { GuitarStage, guitarGeometry } = await import('/stage.js');
    env.wasm.wasmPaths = '/ort/';
    const inp = new Float32Array(await (await fetch('/in.f32')).arrayBuffer());
    const meta = await (await fetch('/meta.json')).json();
    const stage = new GuitarStage(meta, guitarGeometry());
    const frames = stage.roformer.frames;
    const s = await InferenceSession.create(await (await fetch('/m.onnx')).arrayBuffer(), { executionProviders: ['webgpu'], graphOptimizationLevel: 'all', freeDimensionOverrides: { frames } });
    const t = new Tensor('float32', stage.roformer.x, [1, frames, stage.roformer.x.length / frames]);
    const xs = [], ms = []; // every run's model input and masks, for guitar_gap_identity.py
    const run = async () => { const o = await s.run({ [s.inputNames[0]]: t }); const d = await o[s.outputNames[0]].getData(); o[s.outputNames[0]].dispose(); xs.push(stage.roformer.x.slice()); ms.push(d.slice()); return d; };
    const N = inp.length / 2, H = 5120;
    const oL = new Float32Array(N), oR = new Float32Array(N);
    let got = 0;
    for (let p = 0; p < N; p += H) {
      const n = Math.min(H, N - p);
      await stage.push(inp.subarray(p, p + n), inp.subarray(N + p, N + p + n), n, run);
      const ready = Math.max(0, stage.ready);
      stage.read(got, ready - got, oL.subarray(got), oR.subarray(got));
      got = ready;
    }
    await fetch('/js_x.f32', { method: 'POST', body: new Blob(xs) });
    await fetch('/js_m.f32', { method: 'POST', body: new Blob(ms) });
    const b64 = (a) => { let s = ''; const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
    return { frames, l: b64(oL.subarray(0, got)), r: b64(oR.subarray(0, got)) };
  });
  fs.writeFileSync(path.join(dir, 'js.f32'), Buffer.concat([Buffer.from(r.l, 'base64'), Buffer.from(r.r, 'base64')]));
  console.log(`GuitarStage frames ${r.frames}`);
} finally {
  await browser.close();
  server.close();
}
