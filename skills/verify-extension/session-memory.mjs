if (process.argv.includes('--help') || process.argv.includes('-h')) { console.log(`${(await import('node:fs')).readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 14).join('\n')}`); process.exit(0); }
// Session memory modes in real Chrome (headed, real GPU): installs a memory model from local files, sets the mode and delay in the popup,
// waits for the ML ladder line and the banner, optionally plays on and switches the mode mid-play. One RESULT line per delay (last lines).
// Usage: node session-memory.mjs [--dist dist] [--models <dir with v3/>] [--model duality|deux|sw] [--mode auto|on|off]
//          [--delays 5,7|max|min|def] [--play <seconds>] [--switch <mode>] [--out <dir>]
// Defaults: dist = repo dist/, models = models-out/hf of the main checkout (read only; the manifest is built from the files in v3/), model duality,
// mode auto, delays max, no sustained play, out = a new temp folder (log, clip, popup screenshots). --switch needs --play: the mode is clicked at half time.
// Env: PW_MODULES (dir whose node_modules has playwright-core), EXE (browser binary; default Playwright's Chrome for Testing).
// Needs ffmpeg (the clip comes from gen-marker.mjs) and a headed run. Exit 0 when every delay gave a result (too slow counts), 1 on a driver failure, 2 on bad arguments.
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { execSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const here = path.dirname(new URL(import.meta.url).pathname);
const repo = path.resolve(here, '../..');
const args = {}; const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) { if (!argv[i].startsWith('--') || i + 1 >= argv.length) { console.error('bad argument: ' + argv[i]); process.exit(2); } args[argv[i].slice(2)] = argv[++i]; }
const bad = (m) => { console.error('session-memory: ' + m); process.exit(2); };
const known = ['dist', 'models', 'model', 'mode', 'delays', 'play', 'switch', 'out'];
for (const k of Object.keys(args)) if (!known.includes(k)) bad('unknown option --' + k);
const MODES = ['auto', 'on', 'off'];
const MODEL = args.model ?? 'duality', MODE = args.mode ?? 'auto', SWITCH = args.switch ?? null;
if (!['duality', 'deux', 'sw'].includes(MODEL)) bad('--model must be duality, deux or sw');
if (!MODES.includes(MODE)) bad('--mode must be auto, on or off');
if (SWITCH && !MODES.includes(SWITCH)) bad('--switch must be auto, on or off');
const PLAY = Number(args.play ?? 0);
if (!Number.isFinite(PLAY) || PLAY < 0) bad('--play needs seconds');
if (SWITCH && !PLAY) bad('--switch needs --play');
const DELS = (args.delays ?? 'max').split(',');
if (!DELS.every((d) => ['max', 'min', 'def'].includes(d) || (d !== '' && Number.isFinite(Number(d))))) bad('--delays: numbers, max, min or def');
const dist = path.resolve(args.dist ?? path.join(repo, 'dist'));
if (!fs.existsSync(path.join(dist, 'manifest.json'))) bad('no manifest.json in ' + dist + ' (run bun run build)');
// Main checkout = parent of the git common dir; a worktree has no models-out of its own that is safe to use.
const mainCheckout = () => path.dirname(path.resolve(repo, execSync('git rev-parse --git-common-dir', { cwd: repo }).toString().trim()));
const modelsRoot = path.resolve(args.models ?? path.join(mainCheckout(), 'models-out/hf'));
const KEY = MODEL + '-mem', vdir = path.join(modelsRoot, 'v3');
const modelFiles = fs.existsSync(vdir) ? fs.readdirSync(vdir).filter((f) => f === KEY + '.onnx' || f === KEY + '-meta.json') : [];
if (!modelFiles.includes(KEY + '.onnx')) bad(`${KEY}.onnx not found in ${vdir}`);
const compatFiles = fs.readdirSync(vdir).filter((f) => /^compat-.*\.onnx$/.test(f));
const manifest = { format: 2, models: { [KEY]: { version: 3, files: Object.fromEntries(modelFiles.map((f) => [f, fs.statSync(path.join(vdir, f)).size])) } } };
if (compatFiles.length) manifest.models.compat = { version: 3, files: Object.fromEntries(compatFiles.map((f) => [f, fs.statSync(path.join(vdir, f)).size])) };
const ff = spawnSync('ffmpeg', ['-version']); if (ff.error) bad('ffmpeg not found');
const require = createRequire(process.env.PW_MODULES ? process.env.PW_MODULES + '/' : path.join(repo, 'package.json'));
const { chromium } = require('playwright-core');
const EXE = process.env.EXE ?? chromium.executablePath();
if (!fs.existsSync(EXE)) bad('browser not found: ' + EXE + ' (bunx playwright-core install chromium, or set EXE)');

const OUT = path.resolve(args.out ?? fs.mkdtempSync(path.join(os.tmpdir(), 'segmem-out-')));
fs.mkdirSync(OUT, { recursive: true });
const logf = fs.createWriteStream(path.join(OUT, 'session-memory.log'));
const T0 = Date.now();
const log = (...a) => { const s = ((Date.now() - T0) / 1000).toFixed(0).padStart(4) + 's ' + a.join(' '); console.log(s); logf.write(s + '\n'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const load = () => execSync('uptime').toString().trim().replace(/.*load/, 'load');
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

// Cleanup runs once, on normal end, error, SIGINT and SIGTERM.
let ctx = null, server = null, ws = null, profile = null, cleaned = false;
const cleanup = async () => {
  if (cleaned) return; cleaned = true;
  try { ws?.close(); } catch { /* already closed */ }
  await Promise.race([ctx?.close().catch(() => {}), sleep(15000)]);
  await new Promise((r) => (server ? server.close(() => r()) : r())); // closes after open connections end
  if (profile) fs.rmSync(profile, { recursive: true, force: true });
};
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { log('signal', sig); server?.closeAllConnections?.(); await cleanup(); process.exit(130); });

const CLIP = path.join(OUT, 'clip.mp4');
let exitCode = 0;
const results = [];
try {
  const g = spawnSync(process.execPath, [path.join(here, 'gen-marker.mjs'), CLIP, '60'], { stdio: 'inherit' });
  if (g.status !== 0 || !fs.existsSync(CLIP)) throw new Error('clip generation failed');
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Expose-Headers': '*' };
  server = http.createServer((req, res) => {
    const u = decodeURIComponent(req.url.split('?')[0]);
    if (u === '/_page.html') return res.writeHead(200, { 'content-type': 'text/html' }).end('<title>t</title><div id=movie_player class=html5-video-player><video class="html5-main-video" src="/_clip.mp4" width=320 loop></video></div>');
    if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
    if (u === '/manifest.json') return res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify(manifest));
    const p = u === '/_clip.mp4' ? CLIP : /^\/v3\/[^/]+$/.test(u) ? path.join(vdir, path.basename(u)) : null;
    if (!p || !fs.existsSync(p)) return res.writeHead(404, cors).end();
    const size = fs.statSync(p).size, m = /bytes=(\d+)-(\d+)?/.exec(req.headers.range || '');
    const ct = u.endsWith('.mp4') ? 'video/mp4' : 'application/octet-stream';
    if (!m) { res.writeHead(200, { ...cors, 'content-type': ct, 'accept-ranges': 'bytes', 'Content-Length': size }); return fs.createReadStream(p).pipe(res); }
    const a = +m[1], b = Math.min(+(m[2] ?? size - 1), size - 1);
    res.writeHead(206, { ...cors, 'content-type': ct, 'accept-ranges': 'bytes', 'Content-Range': `bytes ${a}-${b}/${size}`, 'Content-Length': b - a + 1 });
    fs.createReadStream(p, { start: a, end: b }).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cdpPort = await freePort();
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'segmem-profile-'));
  ctx = await chromium.launchPersistentContext(profile, {
    headless: false, executablePath: EXE, locale: 'en-US', ignoreDefaultArgs: ['--enable-automation'], viewport: { width: 1000, height: 700 },
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--enable-unsafe-webgpu', '--enable-features=Vulkan', `--remote-debugging-port=${cdpPort}`],
  });

  // Worker console lines (the ML worker and worklets) arrive over a raw CDP socket: Playwright does not expose them.
  const mlLines = [], leaks = [], pageLog = [];
  const onMl = (t) => {
    if (/\[leak\]/.test(t)) { const m = /step=(\d+)ms slack=(\d+)ms/.exec(t); if (m) leaks.push({ t: Date.now(), step: +m[1], slack: +m[2] }); return; }
    if (!/all-mixer ml\]|segmem\]/.test(t) || /\[prof\]|vocal level/.test(t)) return;
    const s = t.replace(/\[all-mixer ml\] /, '').slice(0, 260); mlLines.push({ t: Date.now(), s }); log('ml:', s);
  };
  ws = new WebSocket((await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json()).webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('cdp socket failed')); });
  let cid = 0;
  const send = (method, params = {}, sessionId) => ws.send(JSON.stringify({ id: ++cid, method, params, sessionId }));
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Target.attachedToTarget') {
      const sid = m.params.sessionId;
      if (m.params.targetInfo.type === 'worklet') { send('Runtime.runIfWaitingForDebugger', {}, sid); return; }
      send('Runtime.enable', {}, sid);
      send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sid);
      send('Runtime.runIfWaitingForDebugger', {}, sid);
    } else if (m.method === 'Runtime.consoleAPICalled') onMl(m.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  };
  send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });

  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 30000 }));
  const extId = new URL(sw.url()).host;
  await sw.evaluate((b) => chrome.storage.local.set({ 'debug.modelBaseUrl': b, 'debug.mlTiming': true }), base);
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const req = route.request();
    const r = await fetch(base + (req.url().includes('_clip.mp4') ? '/_clip.mp4' : '/_page.html'), { headers: req.headers().range ? { range: req.headers().range } : {} });
    await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body: Buffer.from(await r.arrayBuffer()) });
  });
  const page = await ctx.newPage();
  page.on('console', (m) => { const x = m.text(); if (/All Mixer!\] (engine switch|ML stopped|bypass)/.test(x)) { pageLog.push({ t: Date.now(), s: x }); log('page:', x.slice(0, 200)); } });
  await page.goto('https://www.youtube.com/watch?v=testclip', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.readyState >= 2 && Number.isFinite(v.duration); }, null, { timeout: 60000 });
  const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ url: '*://www.youtube.com/*' }))[0].id);
  const popup = await ctx.newPage(); await popup.setViewportSize({ width: 340, height: 900 });
  await popup.addInitScript(({ tabId, url }) => { chrome.tabs.query = async () => [{ id: tabId, url }]; }, { tabId, url: page.url() });
  await popup.goto(`chrome-extension://${extId}/popup/popup.html`);
  await popup.waitForSelector('#tab-separate', { timeout: 30000 });

  const poke = () => page.mouse.click(300, 300).catch(() => {});
  const play = async () => { await page.evaluate(() => document.querySelector('video').play().catch(() => {})); await poke(); };
  const banner = async () => (await popup.locator('#separation-banner').innerText().catch(() => '-')).replace(/\s+/g, ' ');
  const modeClick = async (m) => { await popup.$eval('#segmem-' + m, (e) => e.click()); await sleep(500); };
  const rd = async () => ({ v: await popup.$eval('#ml-delay', (e) => e.value), min: await popup.$eval('#ml-delay', (e) => e.min), max: await popup.$eval('#ml-delay', (e) => e.max) });
  const setDelay = async (d) => {
    await popup.$eval('#ml-delay', (e, d) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(e, String(d)); e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, d);
    await sleep(300); await popup.$eval('#ml-delay-apply', (e) => e.click()); await sleep(500);
  };
  const stored = async () => sw.evaluate(async (id) => { const s = await chrome.storage.session.get('tab:' + id); const t = s['tab:' + id] ?? {}; return { segmemMode: t.segmemMode, mlModel: t.mlModel, mlDelayS: t.mlDelayS }; }, tabId);
  // Ladder line and banner for one settled state: playing live, "too slow", or timeout.
  const waitState = async (t, ms, mode = MODE) => {
    await sleep(4000);
    // Off prints no ladder line; the warm-up line then marks the engine as ready.
    const find = () => (mlLines.find((l) => l.t >= t && /ladder mode=/.test(l.s)) ?? (mode === 'off' ? mlLines.find((l) => l.t >= t && /warm-up p50/.test(l.s)) : null))?.s ?? null;
    for (const end = Date.now() + ms; Date.now() < end;) {
      const line = find(), b = await banner();
      if (line && /Separating live/.test(b)) return { line, banner: b, playing: true };
      if (line && /ladder mode=slow/.test(line)) return { line, banner: b, playing: false };
      if (!line && /too slow|unavailable/i.test(b)) return { line: null, banner: b, playing: false };
      await poke(); await sleep(1500);
    }
    return { line: find(), banner: await banner(), playing: false, timeout: true };
  };

  await popup.click('#tab-separate'); await popup.click('#advanced-toggle');
  // Pick the model, then wait for the popup to show the download button (a ready popup; it never appeared in one early run).
  await popup.waitForSelector('#ml-model', { timeout: 30000 });
  await popup.click('#ml-model'); await popup.waitForSelector('#ml-model-option-' + MODEL, { timeout: 15000 });
  await popup.$eval('#ml-model-option-' + MODEL, (e) => e.click());
  await play();
  const isInstalled = async () => (await sw.evaluate((k) => chrome.storage.local.get(k), 'modelInstalled.' + KEY))['modelInstalled.' + KEY];
  const hasBtn = await popup.waitForSelector('#model-btn', { timeout: 30000 }).then(() => true).catch(() => false);
  if (!hasBtn && !(await isInstalled())) throw new Error('#model-btn never appeared and the model is not installed');
  log('model line:', await popup.locator('#model-text').innerText().catch(() => '-'));
  const ti = Date.now();
  if (hasBtn && !(await isInstalled())) await popup.click('#model-btn');
  for (;;) {
    const o = await sw.evaluate((ks) => chrome.storage.local.get(ks), ['modelInstalled.' + KEY, 'modelProgress.' + KEY]);
    if (o['modelInstalled.' + KEY]) break;
    if (o['modelProgress.' + KEY]?.phase === 'error') throw new Error('download: ' + o['modelProgress.' + KEY].error);
    if (Date.now() - ti > 300000) throw new Error('download timeout');
    await poke(); await sleep(1000);
  }
  log(KEY, 'installed in', ((Date.now() - ti) / 1000).toFixed(0), 's |', load());

  let first = true;
  for (const d of DELS) {
    const r = await rd(); const val = d === 'max' ? r.max : d === 'min' ? r.min : d === 'def' ? r.v : d;
    const t = Date.now(), n0 = leaks.length, p0 = pageLog.length;
    if (first) { await modeClick(MODE); first = false; }
    if (String(val) !== r.v) await setDelay(val);
    else { log('delay unchanged at', r.v, '(rebuild by mode click)'); await modeClick(MODES.find((m) => m !== MODE)); await modeClick(MODE); }
    await play();
    const res = await waitState(t, 200000);
    let sw2 = null;
    if (PLAY && res.playing) {
      log('sustained play', PLAY, 's', SWITCH ? `(switch to ${SWITCH} at half)` : '', '|', load());
      const ts = Date.now(); let switched = null;
      while (Date.now() - ts < PLAY * 1000) {
        await sleep(5000); await poke();
        const b = await banner(); if (!/Separating live/.test(b)) log('banner:', b.slice(0, 120));
        if (SWITCH && !switched && Date.now() - ts >= PLAY * 500) {
          const t2 = Date.now(); await modeClick(SWITCH); const s2 = await waitState(t2, 200000, SWITCH); switched = { mode: SWITCH, ladder: /ladder mode=(\S+)/.exec(s2.line ?? '')?.[1] ?? '-', playing: s2.playing, banner: s2.banner };
          log('switch result', JSON.stringify(switched));
        }
      }
      sw2 = switched;
    }
    const L = leaks.slice(n0).map((x) => x.step).sort((a, b) => a - b);
    const p95 = L.length ? L[Math.min(L.length - 1, Math.floor(0.95 * L.length))] : '-';
    const gate = /gate[= ]([\d.]+)/.exec(res.line ?? '')?.[1] ?? '-';
    const warm = (/ladder mode=\S+ p95=([\d.]+)/.exec(res.line ?? '') ?? /warm-up p50 \S+ p90 \S+ p95 ([\d.]+)/.exec(res.line ?? ''))?.[1] ?? '-';
    const ladder = /ladder mode=(\S+)/.exec(res.line ?? '')?.[1] ?? (MODE === 'off' ? 'off' : '-');
    const st = await stored();
    const bypass = pageLog.slice(p0).filter((p) => /bypass|ML stopped/.test(p.s)).length;
    log('stored', JSON.stringify(st), '|', load());
    await popup.screenshot({ path: path.join(OUT, `delay-${val}-${MODE}.png`), fullPage: true }).catch(() => {});
    const parts = [`model=${MODEL}`, `mode=${MODE}`, `delay=${val}`, `ladder=${ladder}`, `warmp95=${warm}`, `p95=${L.length ? p95 + 'ms' : '-'}`, `steps=${L.length}`, `gate=${gate}`, `bypass=${bypass}`, `mem=${st.segmemMode ?? '-'}`,
      res.playing ? 'playing=yes' : `playing=no text="${res.banner.slice(0, 100)}"`];
    if (res.timeout) { parts.push('timeout=1'); exitCode = 1; }
    if (sw2) parts.push(`switch=${sw2.mode}:${sw2.ladder}:${sw2.playing ? 'playing' : 'not-playing'}`);
    results.push('RESULT ' + parts.join(' '));
  }
} catch (e) {
  exitCode = 1; log('ERROR', String(e.stack ?? e).slice(0, 600));
} finally {
  await cleanup();
}
for (const r of results) log(r);
log('out folder:', OUT);
await new Promise((r) => logf.end(r));
process.exit(exitCode);
