// Spinner probe on real youtube.com, headed, Separate (ML) on.
// Usage: node skills/verify-extension/spinner-probe.mjs <dist> <outdir> [video-id] [--help]
// Env: PW_MODULES (dir whose node_modules has playwright-core, default cwd), HEADED is always on.
// For a fresh load and for a delay change it samples every ~80 ms: spinner visible, label text,
// and whether the overlay picture moved. It saves a screenshot of the player at the first sample
// of each label ("Preparing vocal separation", "Syncing the sound"). Last line: PASS or FAIL <why>.
// PASS: the spinner is on through each picture freeze (>= FREEZE_MS) and off while the picture moves
// (more than MOVE_GRACE consecutive moving samples with the spinner on fail).
// After the reload it also logs the ad state (ad-showing / ad-interrupting on .html5-video-player) and FAILs if
// "Playing the last seconds" shows while an ad is showing or within AD_END_MS (1000) of an ad `ended`.
// Ads after the reload are not skipped by default (a natural ad end is tested); SKIP_ADS_AFTER_RELOAD=1 skips them.
// Needs a built dist/ and network. The picture moves on real YouTube only, so the mock
// players in fresh-load.mjs and delay-change.mjs cannot catch spinner bugs. Keep <outdir> outside the repo.
import { mkdtempSync, rmSync, mkdirSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

if (process.argv.includes('--help') || process.argv.length < 4) {
  console.log('Usage: node spinner-probe.mjs <dist> <outdir> [video-id]\nEnv: PW_MODULES=<dir with node_modules/playwright-core>, FREEZE_MS (1500), MOVE_GRACE (3), AD_END_MS (1000), SKIP_ADS_AFTER_RELOAD (1 = click Skip after the reload)');
  process.exit(process.argv.includes('--help') ? 0 : 2);
}

const require = createRequire((process.env.PW_MODULES ?? process.cwd()) + '/');
const { chromium } = require('playwright-core');
const dist = resolve(process.argv[2]);
const out = resolve(process.argv[3]);
const vid = process.argv[4] ?? 'dQw4w9WgXcQ';
const FREEZE_MS = Number(process.env.FREEZE_MS ?? 1500);
const MOVE_GRACE = Number(process.env.MOVE_GRACE ?? 3);
const AD_END_MS = Number(process.env.AD_END_MS ?? 1000);
const SKIP_ADS = process.env.SKIP_ADS_AFTER_RELOAD === '1';
mkdirSync(out, { recursive: true });
const logf = join(out, 'spinner-probe.jsonl');
const ev = (o) => appendFileSync(logf, JSON.stringify({ at: new Date().toISOString().slice(11, 23), ...o }) + '\n');
const say = (s) => console.log(s);

// .ytp-spinner has a zero-height box: read its inline display and the label, never its rect.
const DUMP = `(() => {
  const s = document.querySelector('#movie_player .ytp-spinner');
  const o = document.querySelector('canvas.all-mixer-delayed-video');
  const lab = s?.querySelector('.all-mixer-spinner-label');
  let hash = null;
  try { if (o && o.width) { const t = document.createElement('canvas'); t.width = 32; t.height = 18; const x = t.getContext('2d'); x.drawImage(o, 0, 0, 32, 18); const d = x.getImageData(0, 0, 32, 18).data; let h = 0; for (let i = 0; i < d.length; i++) h = (h * 31 + d[i]) | 0; hash = h; } } catch { hash = null; }
  const shown = !!s && getComputedStyle(s).display !== 'none' && !!lab && !lab.hidden && !!lab.textContent;
  const pl = document.querySelector('.html5-video-player');
  const ad = !!pl && (pl.classList.contains('ad-showing') || pl.classList.contains('ad-interrupting'));
  const v = document.querySelector('video.html5-main-video');
  return { hash, overlay: !!o && o.style.display !== 'none', spinner: shown, label: shown ? lab.textContent : '', ad, adDur: ad && v ? v.duration : null, sinceAdEnd: window.__amAdEnd ? Date.now() - window.__amAdEnd : null };
})()`;

// Records when a video `ended` fires while an ad is showing (an ad end, not the real end).
const AD_HOOK = `document.addEventListener('ended', () => { const p = document.querySelector('.html5-video-player'); if (p && (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting'))) window.__amAdEnd = Date.now(); }, true);`;

const profile = mkdtempSync(join(tmpdir(), 'sp-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: false, viewport: { width: 1280, height: 800 },
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--autoplay-policy=no-user-gesture-required', '--enable-unsafe-webgpu', '--enable-features=Vulkan'],
});
const fails = [];
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const extId = new URL(sw.url()).host;
  const url = `https://www.youtube.com/watch?v=${vid}`;
  const page = await ctx.newPage();
  await page.addInitScript(AD_HOOK);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('video.html5-main-video', { timeout: 30000 });
  await page.waitForTimeout(6000);
  const skip = page.locator('.ytp-skip-ad-button, .ytp-ad-skip-button-modern');
  if (await skip.count()) await skip.first().click().catch(() => {});
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id, url);
  const popup = await ctx.newPage();
  await popup.addInitScript(([id, u]) => { chrome.tabs.query = async () => [{ id, url: u }]; }, [tabId, url]);
  await popup.goto(`chrome-extension://${extId}/popup/popup.html`);
  await popup.waitForSelector('#tab-default');
  await page.bringToFront();
  const player = page.locator('#movie_player');
  const shots = new Set();

  // Samples for `secs`; judges freeze/move against the spinner; shoots once per scenario+label.
  const sample = async (scen, secs, after = false) => {
    const t0 = Date.now(); let prev = null; let frozenSince = null; let movingOn = 0; let frozenOff = false; let ads = 0; let adDur = null; let wasAd = false; let adOffAt = null;
    const labels = new Set(); let moved = 0; let frozen = 0;
    while (Date.now() - t0 < secs * 1000) {
      const d = await page.evaluate(DUMP).catch(() => null);
      if (!d) { await page.waitForTimeout(80); continue; }
      const t = Date.now() - t0;
      ev({ scen, t, ...d, hash: d.hash });
      if (after) {
        // YouTube often swaps the ad out without an `ended` event, so an ad-showing to not-showing change counts as an ad end too.
        if (wasAd && !d.ad) adOffAt = t;
        wasAd = d.ad;
        const sinceEnd = Math.min(d.sinceAdEnd ?? Infinity, adOffAt === null ? Infinity : t - adOffAt);
        if (d.ad) { ads++; adDur = d.adDur; if (SKIP_ADS) await skip.first().click({ timeout: 500 }).catch(() => {}); }
        if (d.label === 'Playing the last seconds' && (d.ad || sinceEnd < AD_END_MS) && !frozenOff) frozenOff = `"Playing the last seconds" ${d.ad ? 'during an ad' : `${sinceEnd} ms after an ad end`} at ${t} ms`;
      }
      if (d.spinner) {
        labels.add(d.label);
        const key = `${scen}:${d.label.replace(/\s*\d+\s*s$/, '')}`;
        if (!shots.has(key)) { shots.add(key); await player.screenshot({ path: join(out, `${key.replace(/[^\w]+/g, '-')}.png`) }).catch(() => {}); }
      }
      if (d.overlay && d.hash !== null && prev !== null) {
        if (d.hash !== prev) {
          moved++; frozenSince = null;
          // "Playing the last seconds" (deferEnd) is meant to show while the picture plays out.
          movingOn = d.spinner && d.label !== 'Playing the last seconds' ? movingOn + 1 : 0;
          if (movingOn > MOVE_GRACE) frozenOff = frozenOff || `picture moving with spinner on at ${t} ms`;
        } else {
          frozenSince ??= t; movingOn = 0; frozen++;
          if (t - frozenSince >= FREEZE_MS && !d.spinner && !frozenOff) frozenOff = `picture frozen ${t - frozenSince} ms with spinner off at ${t} ms`;
        }
      }
      if (d.overlay && d.hash !== null) prev = d.hash;
      await page.waitForTimeout(80);
    }
    if (frozenOff) fails.push(`${scen}: ${frozenOff}`);
    say(`${scen}: labels=${JSON.stringify([...labels])} moved=${moved} frozen=${frozen}${after ? ` adSamples=${ads} adDur=${adDur}` : ''}`);
    return labels;
  };

  await popup.click('#tab-separate');
  await page.bringToFront();
  const warm = await sample('warmup', 25);
  // A first load shows the warm-up label; wait until the picture is running again.
  if (![...warm].some((l) => l.startsWith('Preparing vocal separation'))) fails.push('warmup: label "Preparing vocal separation" never shown');

  // Delay change: popup Apply fails while the popup tab is in the background, so send the message.
  const r = await popup.evaluate(async (id) => {
    const k = 'tab:' + id; const st = (await chrome.storage.session.get(k))[k];
    const next = { ...st, mlDelayS: (st.mlDelayS ?? 2) >= 4 ? 2 : 4 };
    await chrome.runtime.sendMessage({ type: 'set-tab-settings', tabId: id, settings: next });
    return { from: st.mlDelayS, to: next.mlDelayS };
  }, tabId);
  say(`delay change ${JSON.stringify(r)}`);
  await page.bringToFront();
  const gap = await sample('delay-change', 40);
  if (![...gap].some((l) => l === 'Syncing the sound' || l.startsWith('Preparing vocal separation'))) fails.push('delay-change: no spinner label shown');

  await page.goto(url, { waitUntil: 'commit' });
  for (let i = 0; i < 20 && !(await page.evaluate(() => !!document.querySelector('video.html5-main-video')).catch(() => false)); i++) await page.waitForTimeout(300);
  const fresh = await sample('fresh-load', 35, true);
  if (![...fresh].some((l) => l.startsWith('Preparing vocal separation'))) fails.push('fresh-load: label "Preparing vocal separation" never shown');
} catch (e) {
  fails.push(`error: ${e.message.split('\n')[0]}`);
} finally {
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}
say(`screenshots and samples in ${out}`);
say(fails.length ? `FAIL ${fails.join('; ')}` : 'PASS spinner on through each freeze, off while the picture moves');
process.exit(fails.length ? 1 : 0);
