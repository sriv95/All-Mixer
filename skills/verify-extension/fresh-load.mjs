if (process.argv.includes('--help') || process.argv.includes('-h')) { console.log(`${(await import('node:fs')).readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 6).join('\n')}`); process.exit(0); }
// Fresh-load check: each load is a new page (new URL), Separate turned on from the popup, then
// picture and tap audio are sampled. Records held state, picture motion and audio start.
// Usage: node fresh-load.mjs <dist-tap> <marker.mp4> <out.jsonl> [loads=3]
// Env: PW_MODULES (dir whose node_modules has playwright-core), HEADED=1
import http from 'node:http';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
const [dist, clip, out] = [resolve(process.argv[2]), resolve(process.argv[3]), resolve(process.argv[4])];
const loads = Number(process.argv[5] ?? 3);
const require = createRequire(process.env.PW_MODULES + '/');
const { chromium } = require('playwright-core');
const size = fs.statSync(clip).size;
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/clip.mp4')) {
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    const a = m ? +m[1] : 0, b = m && m[2] ? +m[2] : size - 1;
    res.writeHead(m ? 206 : 200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': b - a + 1, ...(m ? { 'content-range': `bytes ${a}-${b}/${size}` } : {}) });
    fs.createReadStream(clip, { start: a, end: b }).pipe(res);
  } else res.setHeader('content-type', 'text/html').end('<title>t</title><div id=movie_player><video id=v class=html5-main-video src="/clip.mp4" width=320></video></div>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const local = `http://127.0.0.1:${server.address().port}`;
const profile = mkdtempSync(join(tmpdir(), 'fl-profile-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: process.env.HEADED ? false : true,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--autoplay-policy=no-user-gesture-required', '--enable-unsafe-webgpu'] });
await ctx.route('https://www.youtube.com/**', async (route) => {
  const req = route.request();
  const r = await fetch(local + (req.url().includes('clip.mp4') ? '/clip.mp4' : '/'), { headers: req.headers().range ? { range: req.headers().range } : {} });
  const body = Buffer.from(await r.arrayBuffer());
  await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body });
});
const tgGlobal = { t: 0 };
const log = fs.createWriteStream(out);
const ev = (o) => log.write(JSON.stringify({ at: Date.now(), ...o }) + '\n');
const BAR = `(() => { const dec = (src) => { const c = document.createElement('canvas'); c.width = 320; c.height = 180; const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(src, 0, 0, 320, 180); let n = 0; for (let b = 0; b < 14; b++) { const d = x.getImageData(b * 20 + 8, 8, 4, 4).data; if (d[0] > 128) n |= 1 << b; } return n; };
  const e = document.getElementById('v'); const o = document.querySelector('canvas.all-mixer-delayed-video'); const shown = !!o && o.style.display !== 'none' && o.width > 0;
  let vb = null, ob = null; try { vb = dec(e) } catch {} try { if (shown) ob = dec(o) } catch {}
  return { ct: e.currentTime, paused: e.paused, held: e.hasAttribute('data-all-mixer-hold'), vb, ob, ovShown: shown }; })()`;
const near = (arr, t) => { let lo = 0, hi = arr.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m].t < t) lo = m + 1; else hi = m; } return arr[lo]; };
const q = (a, f) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * f))] : null;
// heard-time decode as analyze.mjs: burst = run of ticks with a clean two-tone symbol, symbol s = ia + 12 ib, media time 0.5 s * s (mod 72 s)
function decodeBursts(ticks, P) {
  const byT = new Map();
  for (const e of ticks) { const k = Math.round(e[0] / 20); const o = byT.get(k); if (!o || e[2] > o[2]) byT.set(k, e); }
  const ks = [...byT.keys()].sort((x, y) => x - y); if (!ks.length) return [];
  const ok = (e) => e && e[3] >= 0 && e[4] >= 0 && e[5] > 0.5 && e[6] > 0.5;
  const bursts = []; let run = [];
  const flush = () => { if (run.length >= 3) { const cnt = new Map(); for (const e of run) { const s = e[3] + 12 * e[4]; cnt.set(s, (cnt.get(s) ?? 0) + 1); } const [s, n] = [...cnt].sort((x, y) => y[1] - x[1])[0]; if (n >= 3) bursts.push({ t: run[0][0] - 10, s }); } run = []; };
  for (let k = ks[0]; k <= ks[ks.length - 1]; k++) { const e = byT.get(k); if (ok(e)) run.push(e); else if (run.length && !ok(byT.get(k + 1)) && !ok(byT.get(k + 2))) flush(); }
  flush();
  let prev = null;
  for (const b of bursts) { let ref; if (prev) ref = prev.m + (b.t - prev.t) / 1000; else { const p = near(P, b.t); ref = p.pic ?? p.ct; } const base = b.s * 0.5, per = 72; b.m = base + per * Math.round((ref - base) / per); prev = b; }
  return bursts;
}
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const extId = new URL(sw.url()).host;
  for (let i = 1; i <= loads; i++) {
    const url = `https://www.youtube.com/watch?v=fresh${i}`;
    const page = await ctx.newPage();
    const ticks = []; let audioAt = null;
    page.on('console', (m) => {
      const t = m.text();
      if (t.startsWith('[All Mixer tap] [')) for (const e of JSON.parse(t.slice(16))) { const [ts, , v] = e; if (ts > tgGlobal.t) ticks.push(e); if (audioAt === null && v > 0.003 && ts > tgGlobal.t) audioAt = ts; }
      if (/All Mixer/.test(t) && !t.startsWith('[All Mixer tap]')) ev({ load: i, console: t.slice(0, 200) });
    });
    await page.goto(url, { waitUntil: 'commit' });
    const tabId = await waitTab(sw, url);
    await page.waitForSelector('#v', { state: 'attached' });
    // setup: turn Separate on from the popup, close it only once applied
    const p = await ctx.newPage();
    await p.addInitScript(([id, u]) => { chrome.tabs.query = async () => [{ id, url: u }]; }, [tabId, url]);
    await p.goto(`chrome-extension://${extId}/popup/popup.html`);
    await p.waitForSelector('#tab-default');
    await p.click('#tab-separate');
    let applied = false;
    for (let k = 0; k < 50 && !applied; k++) {
      await p.waitForTimeout(200);
      const st = await sw.evaluate((id) => chrome.storage.session.get('tab:' + id), tabId);
      applied = /separate/i.test(JSON.stringify(st));
    }
    ev({ load: i, setupApplied: applied });
    await p.close();
    if (!applied) { ev({ load: i, error: 'separate not applied' }); await page.close(); continue; }
    // fresh load with Separate already on, then playback starts (autoplay-like play() once #v exists)
    audioAt = null;
    tgGlobal.t = Date.now(); const tg = tgGlobal.t;
    await page.reload({ waitUntil: 'commit' });
    for (let k = 0; k < 200; k++) { if (await page.evaluate(() => { const v = document.getElementById('v'); if (!v) return false; v.play(); return true; }).catch(() => false)) break; await new Promise((r) => setTimeout(r, 20)); }
    ev({ load: i, playCalledMs: Date.now() - tg });
    // sample the PRESENTED picture (overlay canvas when shown, else #v) until audio has played 10 s (or 60 s timeout)
    const P = []; let firstMotion = null, prev = null, heldBeforeAudio = true;
    while (Date.now() - tg < 60000) {
      const s = await page.evaluate(BAR).catch((e) => ({ err: String(e).slice(0, 80) }));
      const now = Date.now();
      if (s.err) { ev({ load: i, err: s.err }); break; }
      const pic = s.ob !== null ? s.ob / 25 : s.vb !== null ? s.vb / 25 : null;
      const r = { t: now, ct: s.ct, pic, ov: s.ovShown, held: s.held, paused: s.paused };
      P.push(r);
      if (audioAt === null) {
        if (!s.held && !s.paused) heldBeforeAudio = false;
        if (prev && prev.pic != null && pic != null && Math.abs(pic - prev.pic) > 0.03 && firstMotion === null) firstMotion = { t: now, pic };
      }
      ev({ load: i, s: { t: now - tg, ...r, audioStarted: audioAt !== null } });
      prev = r;
      if (audioAt !== null && now - audioAt > 10500) break;
      await page.waitForTimeout(60);
    }
    // heard minus picture over the first 10 s after audio start
    for (let k = 1; k < P.length - 1; k++) { const a = P[k - 1].pic, b = P[k].pic, c = P[k + 1].pic; if (a != null && b != null && c != null && Math.abs(a - c) < 0.6 && Math.abs(b - a) > 0.6) P[k].pic = a; }
    const bursts = decodeBursts(ticks, P);
    const d = bursts.filter((b) => audioAt !== null && b.t >= audioAt - 200 && b.t <= audioAt + 10000).map((b) => { const p = near(P, b.t); return p.pic == null ? null : b.m - p.pic; }).filter((x) => x !== null).sort((x, y) => x - y);
    const mot = P.filter((p, k) => k && p.pic != null && P[k - 1].pic != null && Math.abs(p.pic - P[k - 1].pic) > 0.03 && p.pic !== P[k - 1].pic);
    const firstMotAt = mot.length ? mot[0].t : null;
    ev({ load: i, summary: { reloadToAudioS: audioAt === null ? null : (audioAt - tg) / 1000, reloadToFirstPictureMotionS: firstMotAt === null ? null : (firstMotAt - tg) / 1000,
      pictureMotionBeforeAudioMs: audioAt === null ? null : firstMotAt === null || firstMotAt >= audioAt ? 0 : audioAt - firstMotAt,
      heardMinusPicture: { n: d.length, p50: q(d, 0.5), p95: q(d.map(Math.abs).sort((x, y) => x - y), 0.95) }, heldUntilAudio: heldBeforeAudio, overlayShownAtAudio: audioAt === null ? null : near(P, audioAt).ov } });
    await page.close();
  }
} catch (e) { ev({ error: e.message.split('\n')[0] }); }
finally { await ctx.close(); server.close(); rmSync(profile, { recursive: true, force: true }); log.end(); }

async function waitTab(sw, url) {
  for (let k = 0; k < 50; k++) {
    const id = await sw.evaluate((u) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url === u)?.id), url);
    if (id) return id;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('tab not found');
}
