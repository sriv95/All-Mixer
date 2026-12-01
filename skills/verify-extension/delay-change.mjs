if (process.argv.includes('--help') || process.argv.includes('-h')) { console.log(`${(await import('node:fs')).readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 6).join('\n')}`); process.exit(0); }
// Delay-change check: Separate plays the marker clip while the ML delay limit changes. Usage: node delay-change.mjs <dist-tap> <marker.mp4> <out.jsonl> [d1,d2,...|none]
// Env: PW_MODULES (dir whose node_modules has playwright-core), HEADED=1, WARM=60 and HOLD=70 (seconds), SHOT=<popup png path>, ALLC=1 logs all console, XARGS=<extra chrome flags>.
// Default sequence 4,2,4,3. Analyze with: node analyze.mjs <out.jsonl>
import http from 'node:http';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
const [dist, clip, out] = [resolve(process.argv[2]), resolve(process.argv[3]), resolve(process.argv[4])];
const seq = process.argv[5] === 'none' ? [] : (process.argv[5] ?? '4,2,4,3').split(',').map(Number);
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
const url = 'https://www.youtube.com/watch?v=fake';
const local = `http://127.0.0.1:${server.address().port}`;
const profile = mkdtempSync(join(tmpdir(), 'dr-profile-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: process.env.HEADED ? false : true,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--autoplay-policy=no-user-gesture-required', '--enable-unsafe-webgpu', ...(process.env.XARGS ?? '').split(' ').filter(Boolean)] });
await ctx.route('https://www.youtube.com/**', async (route) => {
  const req = route.request();
  const r = await fetch(local + (req.url().includes('clip.mp4') ? '/clip.mp4' : '/'), { headers: req.headers().range ? { range: req.headers().range } : {} });
  const body = Buffer.from(await r.arrayBuffer());
  await route.fulfill({ status: r.status, headers: Object.fromEntries(r.headers), body });
});
const log = fs.createWriteStream(out);
const t0 = Date.now();
const ev = (o) => log.write(JSON.stringify({ w: (Date.now() - t0) / 1000, ...o }) + '\n');
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const extId = new URL(sw.url()).host;
  const page = await ctx.newPage();
  page.on('console', (m) => { if (process.env.ALLC || /All Mixer/.test(m.text())) ev({ console: m.text().slice(0, 100000) }); });
  await page.goto(url);
  const tabId = await sw.evaluate((u) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url === u)?.id), url);
  await page.evaluate(() => document.getElementById('v').play());
  const p = await ctx.newPage();
  await p.addInitScript(([id, u]) => { chrome.tabs.query = async () => [{ id, url: u }]; }, [tabId, url]);
  await p.goto(`chrome-extension://${extId}/popup/popup.html`);
  await p.waitForSelector('#tab-default');
  await p.click('#tab-separate');
  await p.waitForTimeout(1500);
  await p.screenshot({ path: process.env.SHOT ?? join(tmpdir(), 'all-mixer-popup.png') });
  ev({ popup: (await p.innerText('body')).slice(0, 300) });
  ev({ store: await sw.evaluate((id) => chrome.storage.session.get('tab:'+id), tabId), st: await sw.evaluate((id) => chrome.tabs.sendMessage(id,{type:'get-status'}).catch((e)=>String(e)), tabId).then((x)=>JSON.stringify(x).slice(0,400)) });
  const BAR = `(() => { const dec = (src, W, H) => { const c = document.createElement('canvas'); c.width = 320; c.height = 180; const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(src, 0, 0, 320, 180); let n = 0; for (let b = 0; b < 14; b++) { const d = x.getImageData(b * 20 + 8, 8, 4, 4).data; if (d[0] > 128) n |= 1 << b; } return n; };
    const e = document.getElementById('v'); const o = document.querySelector('canvas.all-mixer-delayed-video'); const shown = !!o && o.style.display !== 'none' && o.width > 0;
    let vb = null, ob = null; try { vb = dec(e) } catch {} try { if (shown) ob = dec(o) } catch {}
    return { w2: Date.now(), ct: e.currentTime, paused: e.paused, held: e.hasAttribute('data-all-mixer-hold'), vb, ob, ovShown: shown }; })()`;
  let n = 0;
  const sample = async () => {
    const v = await page.evaluate(BAR);
    let x = {};
    if (n++ % 5 === 0) {
      const st = await sw.evaluate((id) => chrome.tabs.sendMessage(id, { type: 'get-status' }).catch(() => null), tabId);
      const s = st?.separation;
      x = { eng: s?.latency?.engine, choice: s?.choice?.state, vdelay: st?.videoDelay?.delayMs, ovl: st?.videoDelay?.state, lat: s?.latency?.videoDelayMs };
    }
    ev({ ...v, ...x });
  };
  const run = async (sec) => { const e = Date.now() + sec * 1000; while (Date.now() < e) { await sample(); await page.waitForTimeout(60); } };
  ev({ mark: 'separate-on' });
  await run(Number(process.env.WARM ?? 60)); // warm-up, first chunk
  for (const d of seq) {
    ev({ mark: 'change', delayS: d });
    await p.click('#advanced, button:has-text("Advanced")').catch(() => {});
    await p.waitForSelector('#ml-delay', { timeout: 5000 });
    await p.fill('#ml-delay', String(d));
    await p.click('#ml-delay-apply');
    await run(Number(process.env.HOLD ?? 70));
  }
  ev({ mark: 'done' });
} catch (e) { ev({ error: e.message.split('\n')[0] }); }
finally { await ctx.close(); server.close(); rmSync(profile, { recursive: true, force: true }); log.end(); }
