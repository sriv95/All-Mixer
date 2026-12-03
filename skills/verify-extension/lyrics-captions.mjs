// Lyrics-from-captions probe on real youtube.com, headed. Lyrics hidden at load, source = captions.
// Usage: node skills/verify-extension/lyrics-captions.mjs <dist> <outdir> [video-id] [video-id-2]
// Env: RUNS (repeat per CC state, default 1), PW_MODULES (dir whose node_modules has playwright-core, default cwd), CC=off|on|both (default both), WAIT_S (25).
// For each CC start state it runs: S1 first toggle-on; S2 toggle off then on; S3 SPA nav to video 2 (click a
// related video), then toggle on. Per scenario it samples every 500 ms: CC button aria-pressed, karaoke lines
// (.am-k-line with text) and writes <outdir>/lyrics-captions.json plus a player screenshot per scenario.
// Reports: linesSeen (max non-empty lines), ccEnd. Keep <outdir> outside the repo (or in a gitignored dir).
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

if (process.argv.length < 4) { console.log('Usage: node lyrics-captions.mjs <dist> <outdir> [video-id] [video-id-2]'); process.exit(2); }
const require = createRequire((process.env.PW_MODULES ?? process.cwd()) + '/');
const { chromium } = require('playwright-core');
const dist = resolve(process.argv[2]);
const out = resolve(process.argv[3]);
const vid = process.argv[4] ?? 'dQw4w9WgXcQ';
const vid2 = (process.argv[5] ?? 'yPYZpwSpKmA') === 'related' ? null : (process.argv[5] ?? 'yPYZpwSpKmA'); // video with manual captions; pass 'related' to click a related video
const WAIT_S = Number(process.env.WAIT_S ?? 25);
const RUNS = Number(process.env.RUNS ?? 1);
const modes = ((process.env.CC ?? 'both') === 'both' ? ['off', 'on'] : [process.env.CC]).flatMap((m) => Array.from({ length: RUNS }, (_, i) => ({ m, i: i + 1 })));
mkdirSync(out, { recursive: true });

const DUMP = `(() => {
  const b = document.querySelector('.ytp-subtitles-button');
  const lines = [...document.querySelectorAll('.am-k-line')].map((e) => e.textContent.replace(/\\u200b/g, '').trim()).filter(Boolean);
  const pl = document.querySelector('.html5-video-player');
  let tracks = null; try { tracks = document.querySelector('#movie_player').getPlayerResponse().captions?.playerCaptionsTracklistRenderer?.captionTracks?.map((t) => (t.kind === 'asr' ? 'asr:' : '') + t.languageCode) ?? []; } catch {}
  return { vid: new URL(location.href).searchParams.get('v'), tracks, cc: b ? b.getAttribute('aria-pressed') : null, ccHidden: b ? b.style.display === 'none' || b.hidden : null, lines, ad: !!pl && (pl.classList.contains('ad-showing') || pl.classList.contains('ad-interrupting')), url: location.href.slice(0, 60) };
})()`;

const results = [];
for (const { m: mode, i: runNo } of modes) {
  const profile = mkdtempSync(join(tmpdir(), 'lc-'));
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: false, viewport: { width: 1280, height: 800 },
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--autoplay-policy=no-user-gesture-required'],
  });
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    const setPrefs = (patch) => sw.evaluate(async (p) => { const k = 'lyricsPrefs'; const cur = (await chrome.storage.local.get(k))[k] ?? {}; await chrome.storage.local.set({ [k]: { ...cur, ...p } }); }, patch);
    await setPrefs({ lyricsVisible: false, lyricsSource: 'captions', lyricsDisplayMode: 'karaoke' });
    const page = await ctx.newPage();
    let phase = 'load'; const clicks = [];
    page.on('console', (m) => {
      const t = m.text();
      const c = /CC click trusted=(true|false)/.exec(t);
      if (c) clicks.push({ phase, trusted: c[1] === 'true' });
      else if (/All Mixer|allmixer/i.test(t)) console.log('  [page]', t.slice(0, 200));
    });
    await page.addInitScript(() => document.addEventListener('click', (e) => { if (e.target.closest?.('.ytp-subtitles-button')) console.log('All Mixer probe: CC click trusted=' + e.isTrusted + ' pressedBefore=' + e.target.closest('.ytp-subtitles-button').getAttribute('aria-pressed') + ' t=' + Math.round(performance.now())); }, true));
    await page.goto(`https://www.youtube.com/watch?v=${vid}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('video.html5-main-video', { timeout: 30000 });
    await page.waitForTimeout(6000);
    const skip = page.locator('.ytp-skip-ad-button, .ytp-ad-skip-button-modern');
    if (await skip.count()) await skip.first().click().catch(() => {});
    const dump = () => page.evaluate(DUMP).catch(() => null);
    const waitNoAd = async () => { for (let i = 0; i < 80; i++) { const d = await dump(); if (!d?.ad) return; if (await skip.count()) await skip.first().click().catch(() => {}); await page.waitForTimeout(500); } };
    const setCc = async (want) => {
      for (let i = 0; i < 3; i++) {
        await waitNoAd();
        const d = await dump();
        if (d?.cc === want) break;
        if (d?.cc) await page.locator('.ytp-subtitles-button').click({ timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(1500);
      }
    };
    const toggle = () => page.locator('[data-allmixer-lyrics-btn]').click();
    const lyricsVisible = async () => (await page.locator('[data-allmixer-lyrics-btn]').getAttribute('aria-pressed'));
    const run = async (scen) => {
      const t0 = Date.now(); let maxLines = 0; let sample = null; const trace = [];
      while (Date.now() - t0 < WAIT_S * 1000) {
        const d = await dump();
        if (d) {
          if (d.lines.length > maxLines) { maxLines = d.lines.length; sample = d.lines; }
          const last = trace[trace.length - 1];
          if (!last || last.cc !== d.cc || last.n !== d.lines.length || last.hidden !== d.ccHidden) trace.push({ t: Date.now() - t0, cc: d.cc, n: d.lines.length, hidden: d.ccHidden });
        }
        await page.waitForTimeout(500);
      }
      const end = await dump();
      await page.locator('#movie_player').screenshot({ path: join(out, `${mode}-r${runNo}-${scen}.png`) }).catch(() => {});
      const r = { ccStart: mode, run: runNo, scen, vid: end?.vid, tracks: end?.tracks, linesSeen: maxLines, sample, ccEnd: end?.cc, ccHiddenEnd: end?.ccHidden, adEnd: end?.ad, trace };
      r.pass = maxLines > 0 && end?.cc === (mode === 'on' ? 'true' : 'false');
      results.push(r);
      console.log(`${mode}#${runNo} ${scen}: lyrics=${maxLines > 0 ? 'yes' : 'NO'}(${maxLines}) ccEnd=${r.ccEnd}`);
    };

    const loadUntrusted = clicks.filter((c) => c.phase === 'load' && !c.trusted).length;
    phase = 'probe';
    await setCc(mode === 'on' ? 'true' : 'false');
    console.log(`start CC=${(await dump())?.cc} lyricsPressed=${await lyricsVisible()}`);
    results.push({ ccStart: mode, run: runNo, scen: 'load-no-untrusted-cc-click', untrustedOnLoad: loadUntrusted, pass: loadUntrusted === 0 });
    await toggle();                       // S1
    await run('S1-first-toggle-on');
    await toggle(); await page.waitForTimeout(1000);   // off
    await setCc(mode === 'on' ? 'true' : 'false');
    await toggle();                       // S2
    await run('S2-off-then-on');
    await toggle(); await page.waitForTimeout(1000);   // off
    const link = vid2 ? null : page.locator('ytd-compact-video-renderer a[href^="/watch"], yt-lockup-view-model a[href^="/watch"]').first();
    const href = vid2 ? `/watch?v=${vid2}` : await link.getAttribute('href');
    if (vid2) await page.evaluate((h) => { const a = document.createElement('a'); a.href = h; a.className = 'yt-simple-endpoint'; document.querySelector('ytd-app').appendChild(a); a.click(); }, href);
    else await link.click();              // SPA navigation
    await page.waitForFunction((v) => !location.href.includes(v), vid, { timeout: 20000 });
    await page.waitForTimeout(6000);
    if (await skip.count()) await skip.first().click().catch(() => {});
    console.log(`nav to ${href}`);
    await setCc(mode === 'on' ? 'true' : 'false');
    console.log('  [probe] toggling lyrics on (S3) at ' + Math.round(await page.evaluate(() => performance.now())) + ' cc=' + (await dump())?.cc);
    await toggle();                       // S3
    await run('S3-spa-nav-then-on');
  } catch (e) {
    console.log(`ERROR ${mode}: ${e.message}`);
    results.push({ ccStart: mode, run: runNo, scen: 'error', error: e.message, pass: false });
  } finally {
    await ctx.close().catch(() => {});
    rmSync(profile, { recursive: true, force: true });
  }
}
writeFileSync(join(out, 'lyrics-captions.json'), JSON.stringify(results, null, 2));
console.log(`wrote ${join(out, 'lyrics-captions.json')}`);

console.log('\nccStart run scenario                      lines ccEnd  result');
for (const r of results) console.log(`${r.ccStart.padEnd(7)} ${String(r.run).padEnd(3)} ${r.scen.padEnd(28)} ${String(r.linesSeen ?? r.untrustedOnLoad ?? '-').padEnd(5)} ${String(r.ccEnd ?? '-').padEnd(6)} ${r.pass ? 'PASS' : 'FAIL'}`);
const failed = results.filter((r) => !r.pass).length;
console.log(failed ? `RESULT: FAIL ${failed}` : 'RESULT: PASS');
process.exitCode = failed ? 1 : 0;
