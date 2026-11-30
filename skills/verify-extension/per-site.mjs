// Drives real Chrome with the unpacked dist/ and checks per-site Separate settings.
// Usage: node per-site.mjs <dist-dir> [evidence-dir]   (playwright-core is a devDependency; PW_MODULES optionally overrides where it loads from)
// Prints one PASS/FAIL line per step with the value read. Exit 1 if any step fails.
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const dist = resolve(process.argv[2] ?? 'dist');
const evidence = resolve(process.argv[3] ?? join(tmpdir(), 'verify-extension-evidence'));
mkdirSync(evidence, { recursive: true });
const require = createRequire((process.env.PW_MODULES ?? new URL('../../', import.meta.url).pathname) + '/');
const { chromium } = require('playwright-core');

// One throwaway server on a free port. localhost and 127.0.0.1 are two hostnames for the extension.
const server = http.createServer((_, res) => res.setHeader('content-type', 'text/html').end('<title>t</title><video></video>'));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const A = `http://localhost:${port}/`;
const B = `http://127.0.0.1:${port}/`;

const profile = mkdtempSync(join(tmpdir(), 'verify-ext-profile-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', // new headless: supports extensions
  headless: true,
  args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
});
let failed = 0;
const step = (n, ok, msg) => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'} ${n}: ${msg}`); };

try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const extId = new URL(sw.url()).host;
  const store = (area, key) => sw.evaluate(([a, k]) => chrome.storage[a].get(k).then((o) => o[k] ?? null), [area, key]);
  const tabIdOf = (page) => sw.evaluate((u) => chrome.tabs.query({}).then((ts) => ts.find((t) => t.url === u)?.id), page.url());

  // The popup is opened as a normal tab, so its "active tab" query is pointed at the page under test.
  async function popup(page) {
    const id = await tabIdOf(page);
    const p = await ctx.newPage();
    await p.addInitScript(([id, url]) => { chrome.tabs.query = async () => [{ id, url }]; }, [id, page.url()]);
    await p.goto(`chrome-extension://${extId}/popup/popup.html`);
    await p.waitForSelector('#tab-default');
    await p.waitForTimeout(300);
    return { p, id };
  }
  const mode = (p) => p.getAttribute('#tab-separate', 'aria-selected').then((v) => (v === 'true' ? 'separate' : 'default'));
  const vocal = (p) => p.textContent('#vocal-value').catch(() => null);
  async function turnOnSeparate(p) {
    await p.click('#tab-separate');
    await p.waitForSelector('#vocal');
    await p.waitForTimeout(500);
  }

  // 1. Site A: Separate on, vocal level changed.
  const t1 = await ctx.newPage();
  await t1.goto(A);
  let { p, id } = await popup(t1);
  await turnOnSeparate(p);
  await p.fill('#vocal', '35');
  await p.waitForTimeout(600);
  await p.screenshot({ path: join(evidence, 'step1.png') });
  const siteA = await store('local', 'site:localhost');
  const tab1 = await store('session', `tab:${id}`);
  step(1, tab1?.mode === 'separate' && siteA?.vocalPct === 35 && (await vocal(p)) === '35%', `popup vocal=${await vocal(p)}, tab mode=${tab1?.mode}, site:localhost vocalPct=${siteA?.vocalPct}`);
  await p.close();

  // 2. Reload: still Separate, level kept.
  await t1.reload();
  await t1.waitForTimeout(500);
  ({ p, id } = await popup(t1));
  const m2 = await mode(p);
  const v2 = await vocal(p);
  await p.screenshot({ path: join(evidence, 'step2.png') });
  step(2, m2 === 'separate' && v2 === '35%', `popup mode=${m2}, vocal=${v2}, tabhost=${await store('session', `tabhost:${id}`)}`);
  await p.close();

  // 3. Same site in a new tab: Default.
  const t2 = await ctx.newPage();
  await t2.goto(A + 'second-tab'); // distinct path: tabIdOf finds the tab by exact URL
  await t2.waitForTimeout(500);
  ({ p, id } = await popup(t2));
  const m3 = await mode(p);
  const tab3 = await store('session', `tab:${id}`);
  await p.screenshot({ path: join(evidence, 'step3.png') });
  step(3, m3 === 'default' && (tab3?.mode ?? 'default') === 'default', `popup mode=${m3}, tab:${id} mode=${tab3?.mode ?? 'unset'}, site:localhost vocalPct=${(await store('local', 'site:localhost'))?.vocalPct}`);

  // 4. Separate there: A's level comes back.
  await turnOnSeparate(p);
  const v4 = await vocal(p);
  await p.screenshot({ path: join(evidence, 'step4.png') });
  step(4, v4 === '35%', `popup vocal=${v4} (expected 35%)`);
  await p.close();

  // 5. Same tab, hostname change to B: Default, then Separate shows B's own (default) settings.
  await t2.goto(B + 'second-tab');
  await t2.waitForTimeout(800);
  ({ p, id } = await popup(t2));
  const m5 = await mode(p);
  const tab5 = await store('session', `tab:${id}`);
  const host5 = await store('session', `tabhost:${id}`);
  await turnOnSeparate(p);
  const v5 = await vocal(p);
  await p.screenshot({ path: join(evidence, 'step5.png') });
  const siteB = await store('local', 'site:127.0.0.1');
  const siteA2 = await store('local', 'site:localhost');
  step(5, m5 === 'default' && v5 === '100%' && siteA2?.vocalPct === 35, `after host change mode=${m5} (tab mode=${tab5?.mode}, tabhost=${host5}); Separate vocal=${v5} (expected 100%), site:127.0.0.1 vocalPct=${siteB?.vocalPct ?? 'unsaved'}, site:localhost vocalPct=${siteA2?.vocalPct}`);
  await p.close();
} catch (e) {
  failed++;
  console.log(`FAIL error: ${e.message.split('\n')[0]}`);
} finally {
  await ctx.close();
  server.close();
  rmSync(profile, { recursive: true, force: true });
}
console.log(`evidence: ${evidence}`);
process.exit(failed ? 1 : 0);
