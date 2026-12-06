// s8 (env MUTE=0: no --mute-audio, real output; SKIP_IF_REFUSED=1: no play window when planRof refused) = live7 + audio underrun counting without app src edits: a CDP Runtime.evaluate in the extension's isolated world wraps window.AudioContext (the content script's world, master-chain.ts:359) and reads AudioContext.playbackStats (underrunEvents/underrunDuration) at READY, every 10 s and at the end; prints UNDERRUNS. s7 variant of live_prof.mjs: env MODEL (duality|mdx|...), FLAG, DELAY, PLAY_S (keep playing after warm-up and count [leak] lines), PAUSE=1 (video stays paused). Original header: Live profile run (prof.ts spans, console [prof] lines): waits for the 8 warm-up records, then exits. FLAG=0|1. Was: cached Duality (allMixer.segmem=1) in the real built extension. Usage: DELAY=3 PLAY_S=200 node segmem-live.mjs <evidence-dir> [videoId]
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
const root = process.env.ROOT || '/Users/sriv/Space/worktrees/All-Mixer/live-model-gap';
const { chromium } = createRequire(path.join(root, 'spike/package.json'))('playwright');
const ext = process.env.EXT_DIR || path.join(root, 'dist'); // EXT_DIR: built extension (segmem flag code is only on feat/segment-memory-proto)
const modelDir = process.env.MODEL_DIR || path.join(root, 'models-out/hf'); // MODEL_DIR: alt model server root (s3: dir whose v2/duality.onnx is the memory file)
const out = process.argv[2]; fs.mkdirSync(out, { recursive: true });
const ID = process.argv[3] || 'kJQP7kiw5Fk';
const MODEL = process.env.MODEL || 'duality', PAUSE = process.env.PAUSE === '1';
const DELAY = Number(process.env.DELAY || 3), PLAY_S = Number(process.env.PLAY_S || 200);
const logf = fs.createWriteStream(path.join(out, `run-${DELAY}s.log`));
const log = (...a) => { const s = new Date().toISOString().slice(11, 19) + ' ' + a.join(' '); console.log(s); logf.write(s + '\n'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLIP = process.env.CLIP; // local mp4 (YouTube blocks repeated automated loads with a captcha)
const server = http.createServer((req, res) => {
  if (REQLOG && !/_page|_clip/.test(req.url)) REQLOG.write(`${new Date().toISOString().slice(11, 19)} ${req.method} ${req.url} ${req.headers.range || ''}\n`);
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
// Timing runs use Chrome for Testing 159 (bundled Playwright Chromium 153 is ~12% slower on the ORT-web step). EXE overrides.
const EXE = process.env.EXE || path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
if (!fs.existsSync(EXE)) { console.error(`browser not found: ${EXE} (set EXE=<path to Chrome for Testing >= user's Chrome>)`); process.exit(2); }
const profile = process.env.PROFILE || fs.mkdtempSync(path.join(os.tmpdir(), 'am-segmem-')); // PROFILE: persistent profile dir (C/D)
const REQLOG = process.env.REQLOG ? fs.createWriteStream(process.env.REQLOG, { flags: 'a' }) : null;
const ctx = await chromium.launchPersistentContext(profile, {
  headless: false, executablePath: EXE, locale: 'en-US',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  ignoreDefaultArgs: ['--enable-automation'], viewport: { width: 1400, height: 900 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--autoplay-policy=no-user-gesture-required', ...(process.env.MUTE === '0' ? [] : ['--mute-audio']), '--disable-blink-features=AutomationControlled', '--enable-unsafe-webgpu', '--enable-features=Vulkan', '--remote-debugging-port=9334', ...(process.env.TRACE_GC ? ['--js-flags=--trace-gc', '--enable-logging=stderr'] : [])],
});
const leaks = [], levels = [], profs = [];
let ready = null; // warm-up record (p50/p90/p95/baseMs) from ml-page's window.__amProf (postMessage capture, no worker console)
const poll = async () => { if (process.env.DBG) log('frames', ctx.pages().map((p) => p.frames().map((f) => f.url().slice(-25)).join(',')).join(' | ')); for (const p of ctx.pages()) for (const f of p.frames()) { if (!/ml\.html/.test(f.url())) continue; const a = await f.evaluate(() => window.__amProf ?? []).catch((e) => { if (process.env.DBG) log('poll err', String(e).slice(0, 150)); return null; }); if (process.env.DBG) log('poll', f.url().slice(-30), a ? a.length : null, JSON.stringify(await f.evaluate(async () => ({ t: (await chrome.storage.local.get('debug.mlTiming'))['debug.mlTiming'], w: typeof Worker, keys: Object.keys(window).filter((k) => /^__am/.test(k)) })).catch((e) => String(e)))); if (!a) continue; profs.length = 0; for (const r of a) { if (r.ready) ready = r; else profs.push('[prof] ' + JSON.stringify(r)); } } };
const onMl = (m) => { const t = m.text(); if (process.env.DBG && (process.env.DBG === '2' || /all.?mixer/i.test(t)) && !/all-mixer ml\]/.test(t)) log('dbg:', t.slice(0, 300)); if (/all-mixer ml\]/.test(t)) { log('ml:', t.slice(0, 700)); if (/level/.test(t)) levels.push(t); if (/\[leak\]/.test(t)) leaks.push(t); if (/\[prof\]/.test(t)) profs.push(t); } };
const ws = new WebSocket((await (await fetch('http://127.0.0.1:9334/json/version')).json()).webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let cid = 0;
const send = (method, params = {}, sessionId) => ws.send(JSON.stringify({ id: ++cid, method, params, sessionId }));
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (process.env.DBG && m.error) log('cdp error', JSON.stringify(m).slice(0, 200));
  if (m.method === 'Target.attachedToTarget') {
    const sid = m.params.sessionId;
    if (process.env.DBG) log('attach', m.params.targetInfo.type, m.params.targetInfo.url.slice(0, 80));
    if (m.params.targetInfo.type === 'worklet') { send('Runtime.runIfWaitingForDebugger', {}, sid); return; }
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
if (process.env.PWW === '1') { const hook = (pg) => pg.on('worker', (w) => { if (process.env.DBG) log('pw worker', w.url().slice(-40)); w.on('console', (m) => onMl(m)); }); ctx.pages().forEach(hook); ctx.on('page', hook); }
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
const extId = new URL(sw.url()).host; console.log('MARKER', extId, await sw.evaluate(() => self.__amMark + ' v' + chrome.runtime.getManifest().version));
await sw.evaluate((d) => chrome.storage.local.set({ 'debug.modelBaseUrl': 'http://127.0.0.1:8766', 'debug.mlTiming': true, ...(d.sm ? { 'debug.mlStallMs': d.sm, 'debug.mlStallAfterMs': d.sa } : {}), mode: 'separate', mlModel: d.m, mlDelayS: d.d }), { d: DELAY, m: MODEL, sm: +(process.env.STALL_MS || 0), sa: +(process.env.STALL_AFTER_MS ?? 5000) });
if (process.env.DBG) log('storage', JSON.stringify(await sw.evaluate(() => chrome.storage.local.get(null))).slice(0, 300));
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
if (process.env.SEGMEMEMPTY) await pre.evaluate((k) => localStorage.setItem('allMixer.segmemEmpty', k), process.env.SEGMEMEMPTY); // SEGMEMEMPTY=1: empty-cache mode (keep 0, cache never fed forward)
if (process.env.SEGMEMKEEP) await pre.evaluate((k) => localStorage.setItem('allMixer.segmemKeep', k), process.env.SEGMEMKEEP); // SEGMEMKEEP=<n>: cached frames override (read by ml.html at start)
log('keep', await pre.evaluate(() => localStorage.getItem('allMixer.segmemKeep')));
log('flag', await pre.evaluate(() => localStorage.getItem('allMixer.segmem')));
const page = await ctx.newPage();
await page.goto(`https://www.youtube.com/watch?v=${ID}`, { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#movie_player video', { timeout: 60000, state: 'attached' }).catch(async (e) => { await page.screenshot({ path: path.join(out, 'fail.png') }); log('title', await page.title(), page.url()); throw e; });
await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.readyState >= 2 && Number.isFinite(v.duration); }, null, { timeout: 60000 });
await page.waitForTimeout(2500);
const cdp = await ctx.newCDPSession(page); const worlds = [];
cdp.on('Runtime.executionContextCreated', (e) => { if ((e.context.origin || '').startsWith('chrome-extension://' + extId)) worlds.push(e.context.id); });
await cdp.send('Runtime.enable'); await sleep(500);
const PATCH = '(()=>{if(window.__amPatched)return "already";window.__amPatched=1;window.__amCtxs=[];const A=window.AudioContext;const W=function(...a){const c=new A(...a);window.__amCtxs.push(c);return c};W.prototype=A.prototype;window.AudioContext=W;return "patched"})()';
const READ = 'JSON.stringify((window.__amCtxs||[]).map((c)=>({st:c.state,t:+c.currentTime.toFixed(2),ps:c.playbackStats?{e:c.playbackStats.underrunEvents,d:+c.playbackStats.underrunDuration.toFixed(4),tot:+c.playbackStats.totalDuration.toFixed(2)}:null})))';
const ev = async (expr) => { let last = 'noworld'; for (const id of worlds) { const r = await cdp.send('Runtime.evaluate', { expression: expr, contextId: id, returnByValue: true }).catch((e) => ({ exceptionDetails: String(e) })); if (r.result && r.result.value !== undefined) last = r.result.value; } return last; };
log('worlds', worlds.length, 'patch', await ev(PATCH));
const ur = async (tag) => { const v = await ev(READ); log('UR', tag, v); return v; };
const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ url: '*://www.youtube.com/*' }))[0].id);
const popup = await ctx.newPage();
await popup.setViewportSize({ width: 380, height: 900 });
await popup.addInitScript(({ tabId, url }) => { chrome.tabs.query = async () => [{ id: tabId, url }]; }, { tabId, url: page.url() });
await popup.goto(`chrome-extension://${extId}/popup/popup.html`);
await popup.click('#tab-separate');
if ((await popup.getAttribute('#advanced-toggle', 'aria-expanded')) !== 'true') await popup.click('#advanced-toggle');
if (MODEL !== 'mdx') { await popup.click('#ml-model');
await sleep(500);
await popup.$eval('#ml-model-option-' + MODEL, (e) => e.click()); }
await sleep(1500);
if (DELAY !== 3) {
  await popup.$eval('#ml-delay', (e, d) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, String(d)); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, DELAY);
  await sleep(300); await popup.$eval('#ml-delay-apply', (e) => e.click()); log('delay limit', await popup.$eval('#ml-delay', (e) => e.value));
}
if (!PAUSE) await page.evaluate(() => document.querySelector('video').play().catch(() => {})); else await page.evaluate(() => document.querySelector('video').pause());
const hasBtn = await popup.waitForSelector('#model-btn', { timeout: MODEL === 'mdx' ? 4000 : 15000 }).then(() => true, () => false);
log('model line:', await popup.locator('#model-text').innerText().catch(() => '-'));
{ const d0 = await sw.evaluate(async () => { const o = await chrome.storage.local.get(null); const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('models', { create: true }); const names = []; for await (const [n] of d.entries()) names.push(n); return { keys: Object.keys(o).filter((k) => /^model(Installed|Remote|Progress)\./.test(k)).sort(), opfs: [...new Set(names.map((n) => n.replace(/\.\d{4}$/, '')))] }; }); log('BEFORE', JSON.stringify(d0)); }
log('btn text', hasBtn ? await popup.locator('#model-btn').innerText() : 'none');
const t0 = Date.now();
if (hasBtn) await popup.click('#model-btn');
for (; hasBtn;) {
  const o = await sw.evaluate((ks) => chrome.storage.local.get(ks), ['modelInstalled.' + (process.env.INST_ID || MODEL), 'modelProgress.' + (process.env.INST_ID || MODEL)]);
  if (o['modelInstalled.' + (process.env.INST_ID || MODEL)]) break;
  if (o['modelProgress.' + (process.env.INST_ID || MODEL)]?.phase === 'error') throw new Error('download: ' + o['modelProgress.' + (process.env.INST_ID || MODEL)].error);
  if (Date.now() - t0 > 300000) throw new Error('download timeout');
  await page.mouse.click(300, 300); await sleep(1000); // user gesture so the AudioContext can run
}
log('duality installed in', ((Date.now() - t0) / 1000).toFixed(0), 's');
if (process.env.RELOAD !== '0') { // model installed before the page loads, as a user who downloaded it earlier: first (not-downloaded) engine start is discarded
  await sleep(2500); profs.length = 0; leaks.length = 0; log('reload page');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.readyState >= 2 && Number.isFinite(v.duration); }, null, { timeout: 60000 });
  if (!PAUSE) await page.evaluate(() => document.querySelector('video').play().catch(() => {}));
  await sleep(1000);
  await page.mouse.click(300, 300); // user gesture after the reload so the AudioContext runs
}
for (let i = 0; i < 150 && profs.length < 8 && !(process.env.READY_BREAK === '1' && ready) && !((PAUSE || MODEL === 'mdx') && i > 15); i++) { await sleep(1000); await poll(); }
await sleep(3000); await poll(); log('READY', JSON.stringify(ready));
if (ready) fs.writeFileSync(path.join(out, 'ready.json'), JSON.stringify(ready));
if (Number(process.env.PLAY_S || 0) > 0 && !(process.env.SKIP_IF_REFUSED === '1' && !ready)) { if (!PAUSE) log('video', await page.evaluate(() => { const v = document.querySelector('video'); return `paused=${v.paused} t=${v.currentTime.toFixed(1)}`; })); { const u0 = await ur('ready'); const L0 = leaks.length; const cnt = (a) => `miss ${a.filter((t) => /reason=miss/.test(t)).length} slow ${a.filter((t) => /reason=slow/.test(t)).length} total ${a.length}`; for (let el = 0; el < Number(process.env.PLAY_S); el += 10) { await sleep(10000); await ur('t' + (el + 10)); } log('PLAYWINDOW leaks', cnt(leaks.slice(L0))); log('UNDERRUNS start', u0, 'end', await ur('end')); } if (!PAUSE) log('video', await page.evaluate(() => { const v = document.querySelector('video'); return `paused=${v.paused} t=${v.currentTime.toFixed(1)}`; })); }
log('status', JSON.stringify(await popup.evaluate((id) => chrome.tabs.sendMessage(id, { type: 'get-status' }).catch((e) => String(e)), tabId)).slice(0, 1800));
log('LEAKS', leaks.length, 'miss', leaks.filter((t) => /reason=miss/.test(t)).length, 'slow', leaks.filter((t) => /reason=slow/.test(t)).length, 'profs', profs.length);
const pop2 = await ctx.newPage(); await pop2.addInitScript(({ tabId, url }) => { chrome.tabs.query = async () => [{ id: tabId, url }]; }, { tabId, url: page.url() }); await pop2.goto(`chrome-extension://${extId}/popup/popup.html`); await sleep(3000);
log('popup', (await pop2.locator('body').innerText().catch(() => '-')).replace(/\s+/g, ' ').slice(0, 260));
log('SUMMARY prof records', profs.length);
fs.writeFileSync(path.join(out, `prof-flag${process.env.FLAG ?? '1'}.jsonl`), profs.map((t) => t.replace(/^.*\[prof\] /, '')).join('\n') + '\n');
const dump = await sw.evaluate(async () => { const o = await chrome.storage.local.get(null); const d = await (await navigator.storage.getDirectory()).getDirectoryHandle('models', { create: true }); const names = []; for await (const [n] of d.entries()) names.push(n); return { keys: Object.keys(o).filter((k) => /^model(Installed|Remote|Progress)\./.test(k)).sort().map((k) => k + '=' + JSON.stringify(o[k]).slice(0, 120)), opfs: names.sort() }; });
log('STORAGE', JSON.stringify(dump.keys)); log('OPFS', dump.opfs.length, JSON.stringify([...new Set(dump.opfs.map((n) => n.replace(/\.\d{4}$/, '')))]));
await ctx.close(); server.close(); if (!process.env.PROFILE) fs.rmSync(profile, { recursive: true, force: true });
process.exit(0);
