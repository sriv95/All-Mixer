// Live profile run (prof.ts spans, console [prof] lines): waits for the 8 warm-up records, then exits. FLAG=0|1. Was: cached Duality (allMixer.segmem=1) in the real built extension. Usage: DELAY=3 PLAY_S=200 node segmem-live.mjs <evidence-dir> [videoId]
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
const root = '/Users/sriv/Space/worktrees/All-Mixer/segment-memory-proto';
const { chromium } = createRequire(path.join(root, 'spike/package.json'))('playwright');
const ext = path.join(root, 'dist');
const modelDir = path.join(root, 'models-out/hf');
const out = process.argv[2]; fs.mkdirSync(out, { recursive: true });
const ID = process.argv[3] || 'kJQP7kiw5Fk';
const DELAY = Number(process.env.DELAY || 3), PLAY_S = Number(process.env.PLAY_S || 200);
const logf = fs.createWriteStream(path.join(out, `run-${DELAY}s.log`));
const log = (...a) => { const s = new Date().toISOString().slice(11, 19) + ' ' + a.join(' '); console.log(s); logf.write(s + '\n'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLIP = process.env.CLIP; // local mp4 (YouTube blocks repeated automated loads with a captcha)
const server = http.createServer((req, res) => {
  if (req.url === '/_page.html') return res.writeHead(200, { 'content-type': 'text/html' }).end('<title>t</title><div id=movie_player class=html5-video-player><video class="html5-main-video" src="/_clip.mp4" width=320 loop></video></div>');
  if (req.url === '/_clip.mp4') {
    const size = fs.statSync(CLIP).size, m = /bytes=(\d+)-(\d+)?/.exec(req.headers.range || ''), a = m ? +m[1] : 0, b = m ? Math.min(+(m[2] ?? size - 1), size - 1) : size - 1;
    res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': b - a + 1, ...(m ? { 'content-range': `bytes ${a}-${b}/${size}` } : {}) });
    return fs.createReadStream(CLIP, { start: a, end: b }).pipe(res);
  }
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
await new Promise((r) => server.listen(8766, '127.0.0.1', r));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'am-segmem-'));
const ctx = await chromium.launchPersistentContext(profile, {
  headless: false, channel: 'chromium', locale: 'en-US',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  ignoreDefaultArgs: ['--enable-automation'], viewport: { width: 1400, height: 900 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-blink-features=AutomationControlled', '--enable-unsafe-webgpu', '--enable-features=Vulkan', '--remote-debugging-port=9334', ...(process.env.TRACE_GC ? ['--js-flags=--trace-gc', '--enable-logging=stderr'] : [])],
});
const leaks = [], levels = [], profs = [];
const onMl = (m) => { const t = m.text(); if (/all-mixer ml\]/.test(t)) { log('ml:', t.slice(0, 400)); if (/level/.test(t)) levels.push(t); if (/\[leak\]/.test(t)) leaks.push(t); if (/\[prof\]/.test(t)) profs.push(t); } };
const ws = new WebSocket((await (await fetch('http://127.0.0.1:9334/json/version')).json()).webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let cid = 0;
const send = (method, params = {}, sessionId) => ws.send(JSON.stringify({ id: ++cid, method, params, sessionId }));
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.method === 'Target.attachedToTarget') {
    const sid = m.params.sessionId;
    send('Runtime.enable', {}, sid); send('Network.enable', {}, sid);
    send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sid);
    send('Runtime.runIfWaitingForDebugger', {}, sid);
  } else if (m.method === 'Runtime.consoleAPICalled') {
    onMl({ text: () => m.params.args.map((a) => a.value ?? a.description ?? '').join(' ') });
  } else if (m.method === 'Network.requestWillBeSent' && /duality/.test(m.params.request.url)) {
    log('NET', m.params.request.url.slice(0, 150));
  }
};
send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
const extId = new URL(sw.url()).host;
await sw.evaluate((d) => chrome.storage.local.set({ 'debug.modelBaseUrl': 'http://127.0.0.1:8766', 'debug.mlTiming': true, mode: 'separate', mlModel: 'duality', mlDelayS: d }), DELAY);
// flag lives in localStorage of the extension origin (ml.html reads it)
await ctx.route('https://www.youtube.com/**', async (route) => {
  const req = route.request();
  const local = 'http://127.0.0.1:8766' + (req.url().includes('_clip.mp4') ? '/_clip.mp4' : '/_page.html');
  const r = await fetch(local, { headers: req.headers().range ? { range: req.headers().range } : {} });
  await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) });
});
const pre = await ctx.newPage();
await pre.goto(`chrome-extension://${extId}/popup/popup.html`);
await pre.evaluate((f) => localStorage.setItem('allMixer.segmem', f), process.env.FLAG ?? '1');
log('flag', await pre.evaluate(() => localStorage.getItem('allMixer.segmem')));
const page = await ctx.newPage();
await page.goto(`https://www.youtube.com/watch?v=${ID}`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#movie_player video', { timeout: 60000, state: 'attached' }).catch(async (e) => { await page.screenshot({ path: path.join(out, 'fail.png') }); log('title', await page.title(), page.url()); throw e; });
await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.readyState >= 2 && Number.isFinite(v.duration); }, null, { timeout: 60000 });
await page.waitForTimeout(2500);
const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ url: '*://www.youtube.com/*' }))[0].id);
const popup = await ctx.newPage();
await popup.setViewportSize({ width: 380, height: 900 });
await popup.addInitScript(({ tabId, url }) => { chrome.tabs.query = async () => [{ id: tabId, url }]; }, { tabId, url: page.url() });
await popup.goto(`chrome-extension://${extId}/popup/popup.html`);
await popup.click('#tab-separate');
await popup.click('#advanced-toggle');
await popup.click('#ml-model');
await sleep(500);
await popup.$eval('#ml-model-option-duality', (e) => e.click());
await sleep(1500);
if (DELAY !== 3) {
  await popup.$eval('#ml-delay', (e, d) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, String(d)); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, DELAY);
  await sleep(300); await popup.$eval('#ml-delay-apply', (e) => e.click()); log('delay limit', await popup.$eval('#ml-delay', (e) => e.value));
}
await page.evaluate(() => document.querySelector('video').play().catch(() => {}));
await popup.waitForSelector('#model-btn', { timeout: 15000 });
log('model line:', await popup.locator('#model-text').innerText());
const t0 = Date.now();
await popup.click('#model-btn');
for (;;) {
  const o = await sw.evaluate((ks) => chrome.storage.local.get(ks), ['modelInstalled.duality', 'modelProgress.duality']);
  if (o['modelInstalled.duality']) break;
  if (o['modelProgress.duality']?.phase === 'error') throw new Error('download: ' + o['modelProgress.duality'].error);
  if (Date.now() - t0 > 300000) throw new Error('download timeout');
  await sleep(1000);
}
log('duality installed in', ((Date.now() - t0) / 1000).toFixed(0), 's');
for (let i = 0; i < 150 && profs.length < 8; i++) await sleep(1000);
await sleep(3000);
log('SUMMARY prof records', profs.length);
fs.writeFileSync(path.join(out, `prof-flag${process.env.FLAG ?? '1'}.jsonl`), profs.map((t) => t.replace(/^.*\[prof\] /, '')).join('\n') + '\n');
await ctx.close(); server.close(); fs.rmSync(profile, { recursive: true, force: true });
process.exit(0);
