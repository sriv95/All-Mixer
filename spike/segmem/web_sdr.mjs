// Browser half of the app-chained SDR eval (driver: web_sdr.py, which preps the mixes, calls this and scores).
// Real built extension (dist/, `bun run build` first) in Chrome for Testing 159, WebGPU fp16: the app's ML host (ml.html + ml-worker, deux-mem / sw-mem
// installed through the extension's own model-install from a local copy of models-out/hf) and its OfflineSeparator chain a whole song, segment memory
// carried block to block. mem=off sets allMixer.segmemEmpty=1 (same file, keep 0, empty cache every step). Plan = the export path (offline: no speed gates, no mid-play switch-off), delayMs 1646 plans block 63488 (planRof at base 1 ms; the live 3 s plan depends on the GPU speed, 136 frames on this Mac).
// Geometry asserted: deux 166 frames, sw 144 (torch eval used 143; the app's planRof gives 144 at this block), block 63488.
//   node spike/segmem/web_sdr.mjs --model deux|sw --mem on|off --out DIR --songs 0,1,2   (DIR/mix/<i>.f32 planar [2,N]; writes DIR/stems/<model>-<mem>/<i>.f32 + .json)
// Resumable: a song with its .json is skipped. Env: EXE (browser), EXT_DIR (extension), MODEL_DIR (default models-out/hf), HEADLESS is not possible (WebGPU fp16 needs headed).
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const MODEL = arg('model'), MEM = arg('mem'), OUT = path.resolve(arg('out')), SONGS = (arg('songs') || '').split(',').filter(Boolean).map(Number);
if (!['deux', 'sw'].includes(MODEL) || !['on', 'off'].includes(MEM) || !arg('out')) { console.error('usage: --model deux|sw --mem on|off --out DIR --songs 0,1,..'); process.exit(2); }
const EXPECT = { deux: { frames: 166, block: 63488 }, sw: { frames: 144, block: 63488 } }[MODEL];
const ext = process.env.EXT_DIR || path.join(root, 'dist');
const modelDir = process.env.MODEL_DIR || path.join(root, 'models-out/hf');
const stemDir = path.join(OUT, 'stems', `${MODEL}-${MEM}`); fs.mkdirSync(stemDir, { recursive: true });
const todo = SONGS.filter((i) => !fs.existsSync(path.join(stemDir, `${i}.json`)));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
if (!todo.length) { log('nothing to do'); process.exit(0); }

// page bundle (outside the repo)
const pageJs = path.join(OUT, 'page.js');
execFileSync('bun', ['build', path.join(here, 'web_sdr_page.ts'), '--outfile', pageJs, '--target', 'browser'], { cwd: root, stdio: 'pipe' });

const server = http.createServer((req, res) => { // model files for the install
  const p = path.join(modelDir, decodeURIComponent(req.url.split('?')[0]));
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Expose-Headers': '*' };
  if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
  if (!p.startsWith(modelDir) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return res.writeHead(404, cors).end();
  const size = fs.statSync(p).size, m = /bytes=(\d+)-(\d+)?/.exec(req.headers.range || '');
  if (!m) return res.writeHead(200, { ...cors, 'Content-Length': size }) && fs.createReadStream(p).pipe(res);
  const a = +m[1], b = Math.min(+(m[2] ?? size - 1), size - 1);
  res.writeHead(206, { ...cors, 'Content-Range': `bytes ${a}-${b}/${size}`, 'Content-Length': b - a + 1 });
  fs.createReadStream(p, { start: a, end: b }).pipe(res);
});
await new Promise((r) => server.listen(8767, '127.0.0.1', r));

const EXE = process.env.EXE || path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
if (!fs.existsSync(EXE)) { console.error('browser not found: ' + EXE); process.exit(2); }
const profile = path.join(OUT, 'profile'); // persistent: the model install stays between runs
fs.mkdirSync(profile, { recursive: true });
const ctx = await chromium.launchPersistentContext(profile, {
  headless: false, executablePath: EXE, locale: 'en-US', ignoreDefaultArgs: ['--enable-automation'], viewport: { width: 900, height: 600 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--mute-audio', '--enable-unsafe-webgpu', '--enable-features=Vulkan'],
});
const mlLog = [];
const hook = (pg) => pg.on('worker', (w) => w.on('console', (m) => { const t = m.text(); if (/\[segmem\]|all-mixer ml/.test(t)) { mlLog.push(t); log('ml:', t.slice(0, 300)); } }));
ctx.pages().forEach(hook); ctx.on('page', hook);
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
const extId = new URL(sw.url()).host;
const ID = MODEL + '-mem';
await sw.evaluate((o) => chrome.storage.local.set({ 'debug.modelBaseUrl': 'http://127.0.0.1:8767/', ...o }), {});
const pre = await ctx.newPage();
await pre.goto(`chrome-extension://${extId}/popup/popup.html`);
await pre.evaluate(([e, f]) => { localStorage.removeItem('allMixer.segmem'); localStorage.setItem('allMixer.segmemForce', '1'); e ? localStorage.setItem('allMixer.segmemEmpty', '1') : localStorage.removeItem('allMixer.segmemEmpty'); }, [MEM === 'off', 0]);
const installed = async () => (await sw.evaluate((k) => chrome.storage.local.get(k), 'modelInstalled.' + ID))['modelInstalled.' + ID];
if (!(await installed())) {
  log('installing', ID);
  await pre.evaluate((id) => chrome.runtime.sendMessage({ type: 'model-install', id }), ID);
  const t0 = Date.now();
  for (;;) {
    const o = await sw.evaluate((k) => chrome.storage.local.get(k), 'modelProgress.' + ID);
    if (await installed()) break;
    if (o['modelProgress.' + ID]?.phase === 'error') throw new Error('install: ' + o['modelProgress.' + ID].error);
    if (Date.now() - t0 > 600000) throw new Error('install timeout');
    await new Promise((r) => setTimeout(r, 1000));
  }
  log('installed in', ((Date.now() - t0) / 1000).toFixed(0), 's');
}
log('flags', JSON.stringify(await pre.evaluate(() => ({ force: localStorage.getItem('allMixer.segmemForce'), empty: localStorage.getItem('allMixer.segmemEmpty'), segmem: localStorage.getItem('allMixer.segmem') }))));

const BASE = 'https://www.youtube.com/_sdr/';
await ctx.route(BASE + '**', async (route) => {
  const req = route.request(), u = new URL(req.url()), p = u.pathname.replace('/_sdr/', '');
  if (p === 'page.html') return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>sdr</title><script type=module src="/_sdr/page.js"></script>' });
  if (p === 'page.js') return route.fulfill({ status: 200, contentType: 'text/javascript', body: fs.readFileSync(pageJs) });
  if (p.startsWith('mix/')) return route.fulfill({ status: 200, contentType: 'application/octet-stream', body: fs.readFileSync(path.join(OUT, p)) });
  if (p.startsWith('put/')) { fs.writeFileSync(path.join(stemDir, path.basename(p)), req.postDataBuffer()); fs.writeFileSync(path.join(stemDir, path.basename(p) + '.names'), u.searchParams.get('names')); return route.fulfill({ status: 200, body: 'ok' }); }
  return route.fulfill({ status: 404, body: '' });
});
const page = await ctx.newPage();
page.on('pageerror', (e) => log('pageerror', String(e).slice(0, 300)));
await page.goto(BASE + 'page.html');
await page.waitForFunction(() => typeof window.sdrStart === 'function');
const t0 = Date.now();
const ready = await page.evaluate(([u, m]) => window.sdrStart(u, m, 1646), [`chrome-extension://${extId}/ml/ml.html`, MODEL]);
const g = ready.geometry;
log('ready in', ((Date.now() - t0) / 1000).toFixed(0), 's', JSON.stringify({ block: g.block, latency: g.latency, resultOffset: g.resultOffset, adapter: ready.adapter, p95: ready.p95 }));
const modeLine = mlLog.find((l) => /ladder mode=/.test(l)) || '';
log('mode line:', modeLine);
const frames = Number(/frames=(\d+)/.exec(modeLine)?.[1]);
if ((modeLine && frames !== EXPECT.frames) || g.block !== EXPECT.block) { console.error(`GEOMETRY MISMATCH: got frames ${frames} block ${g.block}, expected ${JSON.stringify(EXPECT)}`); await ctx.close(); process.exit(3); }
if (!/mode=on/.test(modeLine) && MEM === 'on') { console.error('memory did not start on: ' + modeLine); await ctx.close(); process.exit(3); }
for (const i of todo) {
  const n0 = mlLog.length;
  const r = await page.evaluate(([i, b]) => window.sdrSong(String(i), b + 'mix/' + i + '.f32', b + 'put/' + i + '.f32'), [i, BASE]);
  const sw1 = mlLog.slice(n0).filter((l) => /switch-off/.test(l));
  fs.writeFileSync(path.join(stemDir, `${i}.json`), JSON.stringify({ ...r, model: MODEL, mem: MEM, geometry: g, frames, ladder: modeLine, switchedOff: sw1.length, wall_s: r.sec }));
  log(`song ${i} ${r.sec.toFixed(1)}s blocks ${r.blocks} stems ${r.stems} nonfinite ${JSON.stringify(r.nonfinite)} rms ${JSON.stringify(r.rms)}${sw1.length ? ' SWITCHED OFF' : ''}`);
}
await ctx.close(); server.close();
process.exit(0);
