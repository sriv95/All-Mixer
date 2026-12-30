// Can threads run in the extension? A throwaway unpacked extension with the shipped manifest settings, with and without the
// COEP/COOP manifest keys, probed (a) in an iframe injected into a real YouTube watch page, (b) in an offscreen document.
//   node spike/bench/cpu_fast_probe.mjs [--threads 4] [--T 128]     (run cpu_fast.mjs first: it prepares results/cpu_fast/)
//   node spike/bench/cpu_fast_probe.mjs --paced [--T 64,96] [--seconds 60] [--video aqz-KE-bpKQ] [--local]
//     --local: if YouTube stops automated playback, serve a stand-in watch page with a generated 1080p30 H.264 clip instead.
//     Live load: in the YouTube iframe, while the video plays at 1080p, one step per block in real time; a baseline window
//     without inference before and after. Prints a table, writes cpu_fast_paced.json (not cpu_fast_probe.json).
// Writes cpu_fast_probe.json. Needs network, Chrome, a throwaway profile (made and removed here).
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const work = path.join(here, 'results/cpu_fast');
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const paced = process.argv.includes('--paced');
const Ts = String(args.T ?? (paced ? '64,96' : 128)).split(',').map(Number);
const threads = Number(args.threads ?? 4), T = Ts[0];
const shipped = JSON.parse(fs.readFileSync(path.join(root, 'public/manifest.json'), 'utf8'));
const out = { date: new Date().toISOString(), variants: {} };

function build(dir, isolate) {
  fs.cpSync(path.join(here, 'cpu_fast_probe'), dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'echo.js'), 'onmessage = (e) => { new Int32Array(e.data.buffer)[0] = 42; postMessage("ok"); }; onmessageerror = () => postMessage("messageerror");\n');
  fs.writeFileSync(path.join(dir, 'content.js'), `
const f = document.createElement('iframe');
f.src = chrome.runtime.getURL('page.html'); f.hidden = true; f.style.cssText = 'display:none';
${isolate ? "f.allow = 'cross-origin-isolated';" : ''}
addEventListener('message', (e) => {
  if (e.source === f.contentWindow) document.documentElement.dataset.probe = JSON.stringify(e.data);
  else if (e.source === window && e.data?.toProbe) f.contentWindow.postMessage(e.data.toProbe, '*');
});
document.documentElement.appendChild(f);
`);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'cpu-fast probe', version: '1', permissions: [...shipped.permissions, 'offscreen'], host_permissions: shipped.host_permissions,
    content_security_policy: shipped.content_security_policy,
    background: { service_worker: 'bg.js' },
    web_accessible_resources: [{ resources: ['page.html'], matches: ['<all_urls>'] }],
    content_scripts: [{ matches: ['https://www.youtube.com/*'], js: ['content.js'], run_at: 'document_idle' }],
    ...(isolate ? { cross_origin_embedder_policy: { value: 'require-corp' }, cross_origin_opener_policy: { value: 'same-origin' } } : {}),
  }, null, 1));
  fs.cpSync(path.join(work, 'worker.js'), path.join(dir, 'worker.js'));
  fs.mkdirSync(path.join(dir, 'ort'));
  for (const f of fs.readdirSync(path.join(root, 'node_modules/onnxruntime-web/dist')).filter((f) => f === 'ort.wasm.bundle.min.mjs' || /^ort-wasm-simd-threaded\.(mjs|wasm)$/.test(f)))
    fs.copyFileSync(path.join(root, 'node_modules/onnxruntime-web/dist', f), path.join(dir, 'ort', f));
  fs.mkdirSync(path.join(dir, 'data'));
  for (const f of ['mdx32.onnx', 'spl32.onnx', 'mix.f32']) fs.copyFileSync(path.join(work, f), path.join(dir, 'data', f));
}

const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]; };
/** Fallback page on the youtube.com origin (so the content script runs): a looping 30 s 1080p30 H.264 clip with moving noise. */
async function standIn(ctx) {
  const file = path.join(work, 'bench1080.mp4');
  if (!fs.existsSync(file)) execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', '-t', '30', '-vf', 'noise=alls=8:allf=t', '-c:v', 'libx264', '-preset', 'fast', '-b:v', '6M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file]);
  const video = fs.readFileSync(file);
  await ctx.route('https://www.youtube.com/**', (route) => {
    if (!route.request().url().includes('/bench.mp4')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>stand-in</title><div id="movie_player"><video src="/bench.mp4" autoplay loop muted style="width:1280px;height:720px"></video></div>' });
    const [, a, b] = /bytes=(\d+)-(\d*)/.exec(route.request().headers().range ?? '') ?? [null, 0, ''];
    const from = Number(a), to = b ? Number(b) : video.length - 1;
    return route.fulfill({ status: 206, headers: { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${from}-${to}/${video.length}` }, body: video.subarray(from, to + 1) });
  });
}

/** 1080p playback, then: baseline, one paced cell per T and path, baseline. Video frames are sampled every 500 ms. */
async function live(page, reply, out) {
  const state = () => page.evaluate(() => {
    const p = document.querySelector('#movie_player'), v = p?.querySelector('video');
    if (!v) return null;
    const q = v.getVideoPlaybackQuality();
    return { t: Date.now(), time: v.currentTime, frames: q.totalVideoFrames, dropped: q.droppedVideoFrames, ad: p.classList.contains('ad-showing'), paused: v.paused, w: v.videoWidth, h: v.videoHeight, visible: document.visibilityState === 'visible' };
  });
  const playing = async () => { // up to 3 min: skip ads, ask for 1080p, until 5 s of the video itself have played
    for (let i = 0, last = null, good = 0; i < 180; i++) {
      await page.locator('.ytp-skip-ad-button, .ytp-ad-skip-button-modern').first().click({ timeout: 200 }).catch(() => {});
      await page.evaluate(() => { const p = document.querySelector('#movie_player'), v = p?.querySelector('video'); p?.setPlaybackQualityRange?.('hd1080', 'hd1080'); if (v) { v.loop = true; v.muted = true; if (v.paused) v.play().catch(() => {}); } });
      const s = await state();
      good = s && !s.ad && !s.paused && s.h >= 1080 && s.time !== last ? good + 1 : 0;
      last = s?.time;
      if (good > 5) return;
      await page.waitForTimeout(1000);
    }
    throw new Error(`video not playing at 1080p: ${JSON.stringify(await state())} ${(await page.locator('#movie_player, ytd-player').first().innerText().catch(() => '')).slice(0, 200)}`);
  };
  await playing();
  const samples = [];
  const sampler = setInterval(() => state().then((s) => s && samples.push(s), () => {}), 500);
  const video = ([a, b]) => {
    const w = samples.filter((s) => s.t >= a && s.t <= b), x = w[0], y = w.at(-1);
    return { frames: y.frames - x.frames, dropped: y.dropped - x.dropped, playedS: w.slice(1).reduce((a, s, i) => a + Math.max(0, s.time - w[i].time), 0), windowS: (y.t - x.t) / 1000, res: [...new Set(w.map((s) => `${s.w}x${s.h}`))].join(' '), ad: w.some((s) => s.ad), stalled: w.some((s) => s.paused), hidden: w.some((s) => !s.visible) };
  };
  const seconds = Number(args.seconds ?? 60);
  const rows = (out.paced = []);
  const baseline = async (name) => {
    const a = Date.now(), load = os.loadavg()[0];
    await page.waitForTimeout(seconds * 1000 + 600);
    rows.push({ name, load: [load, os.loadavg()[0]], video: video([a, Date.now()]) });
    console.log(JSON.stringify(rows.at(-1)));
  };
  try {
    await page.bringToFront();
    await baseline('no inference, before');
    for (const T of Ts) for (const p of ['full', 'mdx']) {
      const blockMs = ((T - 1) * 1024 + 4096) / 2 / 44.1;
      const c = { lib: 'wasm', ep: 'wasm', mdx: 'mdx32.onnx', spl: 'spl32.onnx', threads, T, steps: Math.ceil((seconds * 1000) / blockMs), warm: 3, dump: false, paced: p };
      await playing();
      const load = os.loadavg()[0];
      const r = (await reply({ cmd: 'cell', c }, '"cell"')).result.cell;
      if (r.error) throw new Error(r.error);
      await page.waitForTimeout(600);
      const t = r.steps.map((s) => s.total);
      rows.push({ name: `T=${T} ${p === 'full' ? "today's path" : 'MDX+FFT only'}`, T, path: p, threads: r.info.numThreads, blockMs: r.paced.blockMs, steps: t.length, p50: pct(t, 0.5), p90: pct(t, 0.9), max: Math.max(...t), overran: t.filter((v) => v > r.paced.blockMs).length, maxStartLagMs: Math.max(...r.paced.lags), vocalRms: r.paced.vocalRms, load: [load, os.loadavg()[0]], video: video(r.paced.span) });
      console.log(JSON.stringify(rows.at(-1)));
    }
    await playing();
    await baseline('no inference, after');
  } finally {
    clearInterval(sampler);
  }
  out.source = process.argv.includes('--local') ? 'local 1080p30 H.264 stand-in' : 'YouTube';
  out.stats = await page.evaluate(() => { const s = document.querySelector('#movie_player').getStatsForNerds?.() ?? {}; return { codecs: s.codecs, resolution: s.resolution, dims: s.dims_and_frames?.replace(/<[^>]*>/g, '') }; });
  console.log(JSON.stringify(out.stats));
}

let failed = false;
for (const isolate of paced ? [false] : [false, true]) {
  const name = isolate ? 'coep-coop keys' : 'shipped settings';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-probe-'));
  let ctx;
  try {
    build(path.join(tmp, 'ext'), isolate);
    ctx = await chromium.launchPersistentContext(path.join(tmp, 'profile'), { channel: 'chrome', headless: false, args: ['--enable-unsafe-extension-debugging', ...(paced ? ['--autoplay-policy=no-user-gesture-required', '--disable-backgrounding-occluded-windows', '--window-size=1600,1100'] : [])], ignoreDefaultArgs: ['--disable-extensions'], ...(paced ? { viewport: null } : {}) });
    const cdp = await ctx.browser().newBrowserCDPSession();
    const swWait = ctx.waitForEvent('serviceworker', { timeout: 30000 });
    await cdp.send('Extensions.loadUnpacked', { path: path.join(tmp, 'ext') });
    const sw = ctx.serviceWorkers()[0] ?? (await swWait);
    out.chrome = ctx.browser().version();
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    if (args.local !== undefined || process.argv.includes('--local')) await standIn(ctx);
    await page.goto(`https://www.youtube.com/watch?v=${paced ? (args.video ?? 'aqz-KE-bpKQ') : 'jNQXAC9IVRw'}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const reply = async (cmd, key) => {
      if (cmd) await page.evaluate((c) => { delete document.documentElement.dataset.probe; window.postMessage({ toProbe: c }, '*'); }, cmd);
      await page.waitForFunction((k) => (document.documentElement.dataset.probe ?? '').includes(k), key, { timeout: 240000 });
      return JSON.parse(await page.evaluate(() => document.documentElement.dataset.probe));
    };
    await reply(null, '"loaded"');
    if (paced) { await live(page, reply, out); continue; }
    const v = (out.variants[name] = { url: page.url(), youtubeIframe: (await reply({ cmd: 'probe' }, '"result"')).result });
    // The offscreen document is created and driven from an extension page (a page cannot message the service worker that made it).
    const ext = await ctx.newPage();
    await ext.goto(`chrome-extension://${new URL(sw.url()).host}/page.html`);
    const made = await ext.evaluate(() => chrome.runtime.sendMessage({ cmd: 'offscreen' }));
    if (made !== true) throw new Error(`offscreen: ${made}`);
    v.offscreen = await ext.evaluate(() => chrome.runtime.sendMessage({ cmd: 'probe' }));
    // The threaded model itself, wherever shared memory reaches a worker.
    const c = { lib: 'wasm', ep: 'wasm', mdx: 'mdx32.onnx', spl: 'spl32.onnx', threads, T, steps: 20, warm: 3, dump: false };
    const summary = (r) => r.steps
      ? { threads, T, ...r.info, load: os.loadavg()[0], n: r.steps.length, stats: Object.fromEntries(Object.keys(r.steps[0]).map((k) => [k, { p50: pct(r.steps.map((s) => s[k]), 0.5), p90: pct(r.steps.map((s) => s[k]), 0.9) }])) }
      : { error: r.error };
    await page.bringToFront();
    if (v.youtubeIframe.post?.startsWith('ok')) v.iframeCell = summary((await reply({ cmd: 'cell', c }, '"cell"')).result.cell);
    if (v.offscreen.post?.startsWith('ok')) {
      v.offscreenCell = summary(await ext.evaluate((c) => chrome.runtime.sendMessage({ cmd: 'cell', c }), c));
      const rt = (await reply({ cmd: 'roundtrip', block: v.offscreenCell.block }, '"ms"')).result;
      v.roundtrip = { block: rt.block, n: rt.ms.length, p50: pct(rt.ms, 0.5), p90: pct(rt.ms, 0.9), error: rt.error, broadcastChannelReaches: rt.broadcast };
    }
    console.log(name, JSON.stringify(v));
  } catch (e) {
    failed = true;
    console.log(name, 'FAILED', String(e).slice(0, 600));
  } finally {
    await ctx?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
fs.writeFileSync(path.join(here, paced ? 'cpu_fast_paced.json' : 'cpu_fast_probe.json'), JSON.stringify(out, null, 1) + '\n');
process.exit(failed ? 1 : 0);
