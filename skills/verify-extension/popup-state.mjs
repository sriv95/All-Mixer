// Shows the real popup from dist/ in a chosen model-download state and checks its layout.
// Usage: node popup-state.mjs [options]   (--help lists them; playwright-core as for per-site.mjs)
// One RESULT line (PASS, FAIL or SKIP) and one screenshot per combination. Exit 1 on any FAIL, 2 on bad arguments.
// Stubbed in the popup page: the active tab, its status and settings, the GPU adapter and every model message, so
// nothing is downloaded and no video, ML engine or server is needed.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

const STATES = ['missing', 'missing-nosize', 'downloading', 'error', 'update', 'installed', 'nofp16'];
const MODELS = ['duality', 'deux', 'sw', 'drums', 'guitar', 'compat'];
const WHERE = ['banner', 'advanced', 'export'];
const THEMES = ['light', 'dark'];
const HELP = `Usage: node skills/verify-extension/popup-state.mjs [options]
Lists are comma separated; "all" takes every value.
  --state <list>   ${STATES.join('|')}   (default missing)
  --model <list>   ${MODELS.join('|')}   (default duality; compat = the Default model for a GPU without fp16, shown on such a GPU)
  --where <list>   ${WHERE.join('|')}   (default all)
  --theme <t>      light|dark|both   (default both)
  --compact        compact view
  --width <px>     viewport width   (default 340)
  --out <dir>      screenshots   (default <tmp>/verify-extension-popup)
  --dist <dir>     built extension   (default dist)
  --help`;

const bad = (msg) => { console.error(`${msg}\n\n${HELP}`); process.exit(2); };
let args;
try {
  const string = (d) => ({ type: 'string', default: d });
  args = parseArgs({ options: { state: string('missing'), model: string('duality'), where: string('all'), theme: string('both'), compact: { type: 'boolean', default: false }, width: string('340'), out: string(join(tmpdir(), 'verify-extension-popup')), dist: string('dist'), help: { type: 'boolean', default: false } } }).values;
} catch (e) { bad(e.message); }
if (args.help) { console.log(HELP); process.exit(0); }
const list = (name, all) => {
  if (args[name] === 'all' || (name === 'theme' && args[name] === 'both')) return all;
  const values = args[name].split(',');
  for (const v of values) if (!all.includes(v)) bad(`Unknown --${name} value "${v}". Known: ${all.join(', ')}, ${name === 'theme' ? 'both' : 'all'}.`);
  return values;
};
const [states, models, places, themes] = [list('state', STATES), list('model', MODELS), list('where', WHERE), list('theme', THEMES)];
const width = Number(args.width);
if (!Number.isInteger(width) || width < 200) bad(`--width must be a whole number of at least 200, not "${args.width}".`);
const dist = resolve(args.dist);
if (!existsSync(join(dist, 'manifest.json'))) bad(`No manifest.json in ${dist}: run "bun run build" or pass --dist.`);
const out = resolve(args.out);
mkdirSync(out, { recursive: true });

/** Combinations the app cannot show, from src/. */
function skipReason(state, model, where) {
  if (where !== 'banner') return undefined;
  if (state === 'installed' || state === 'update') return 'an installed model runs, so the ML worker reports no "not downloaded" cause and the banner has no button (src/ml/ml-worker.ts loadSplit, startRoformer)';
  if (state === 'nofp16' && !['drums', 'compat'].includes(model)) return 'the ML worker says "not supported on this GPU", which gets no banner button (src/ml/ml-worker.ts f16 checks, src/popup/ModelDownload.tsx missingModelOf)';
  return undefined;
}

const LABEL = { duality: 'High quality', deux: 'Best Vocal', sw: 'Best Instrumental', drums: 'Drum split', guitar: 'Guitar split' };
const isSplit = (m) => m === 'drums' || m === 'guitar';
const MB = 2 ** 20;
const FORMAT = 2; // MODEL_FORMAT in src/shared/model-store.ts

/** chrome.storage.local records that put the model in the state. */
function records(state, model) {
  const id = ['duality', 'deux', 'sw'].includes(model) ? `${model}-mem` : model;
  const size = model === 'compat' ? 66 * MB : 439 * MB;
  const rec = (version) => ({ format: FORMAT, version, files: { 'x.onnx': size }, checkedAt: Date.now() });
  const o = {};
  if (state !== 'missing-nosize') o[`modelRemote.${id}`] = rec(3);
  if (state === 'installed') o[`modelInstalled.${id}`] = rec(3);
  if (state === 'update') o[`modelInstalled.${id}`] = rec(2);
  if (state === 'downloading') o[`modelProgress.${id}`] = { phase: 'downloading', version: 3, done: Math.round(size * 0.27), total: size, at: Date.now() };
  if (state === 'error') o[`modelProgress.${id}`] = { phase: 'error', version: 3, done: 0, total: size, at: Date.now(), error: 'the connection was lost' };
  // Without fp16 the split models load only after the compat model, so the drum banner needs it installed.
  if (state === 'nofp16' && model === 'drums') o['modelInstalled.compat'] = rec(3);
  return o;
}

/** What the state has to look like: the button label (null: no button) and, without a button, the row text. */
function expected(state, model, where) {
  const unsupported = state === 'nofp16' && ['duality', 'deux', 'sw'].includes(model);
  if (where === 'banner') {
    const label = { downloading: /^Show progress$/, error: /^Try again$/, 'missing-nosize': /^Download$/ }[state] ?? /^Download \(\d+ MB\)$/;
    return { button: label };
  }
  if (unsupported) return { button: null, text: /not supported on this GPU/ };
  if (state === 'nofp16' && model === 'guitar') return { button: null, text: /^Guitar split is not supported on this GPU \(no fp16\)\. Turn it off to separate\.$/ };
  if (state === 'downloading') return { button: null, text: /^Downloading… \d+%/, bar: true };
  if (state === 'installed') return { button: null, text: /installed\.$/, uninstall: true };
  if (state === 'error') return { button: /^Try again$/, text: /^Download failed:/ };
  if (state === 'update') return { button: /^Update$/, text: /^Update available:/ };
  if (state === 'missing-nosize') return { button: /^Download$/, text: /one-time download/ };
  return { button: /^Download \(\d+ MB\)$/, text: /one-time download/ };
}

const require = createRequire((process.env.PW_MODULES ?? new URL('../../', import.meta.url).pathname) + '/');
const { chromium } = require('playwright-core');

const profile = mkdtempSync(join(tmpdir(), 'verify-popup-profile-'));
let ctx;
const cleanup = async () => {
  await ctx?.close().catch(() => undefined);
  rmSync(profile, { recursive: true, force: true });
};
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) process.once(signal, () => void cleanup().finally(() => process.exit(code)));

/** Waits until the element is drawn and has stopped moving (the sections open with an animation). */
async function settle(page, selector) {
  await page.waitForSelector(selector, { timeout: 5000 });
  let last = '';
  for (let i = 0, same = 0; i < 60 && same < 3; i++) {
    await page.waitForTimeout(100);
    const now = await page.evaluate((s) => {
      const r = document.querySelector(s)?.getBoundingClientRect();
      return r && r.height > 0 ? `${r.top},${r.width},${r.height},${document.body.scrollHeight}` : '';
    }, selector);
    same = now && now === last ? same + 1 : 0;
    last = now;
  }
}

const expand = async (page, toggle) => {
  if ((await page.getAttribute(toggle, 'aria-expanded')) !== 'true') await page.click(toggle);
};

async function open(extId, sw, state, model, where) {
  await sw.evaluate((o) => chrome.storage.local.clear().then(() => chrome.storage.local.set(o)), records(state, model));
  const cause = model === 'compat' ? 'this GPU has no fp16 support: download the Default model for this GPU' : `the ${LABEL[model]} model is not downloaded`;
  const settings = { mode: 'separate', mlModel: isSplit(model) || model === 'compat' ? 'mdx' : model, splitInstrumental: model === 'drums', splitGuitar: model === 'guitar' };
  const status = {
    site: 'youtube', videoFound: true, audio: 'hooked', gain: 1, videoDelay: { state: 'off', delayMs: 0 },
    ...(where === 'banner' && { separation: { state: 'on', latency: { engine: 'ml', processingMs: 4000 }, choice: { state: 'unavailable', cause } } }),
  };
  const page = await ctx.newPage();
  await page.setViewportSize({ width, height: 600 });
  await page.addInitScript(({ settings, status, f16, compact }) => {
    localStorage.clear();
    if (compact) localStorage.setItem('compact', '1');
    chrome.tabs.query = async () => [{ id: 1, url: 'https://www.youtube.com/watch?v=abcdefghijk' }];
    chrome.tabs.sendMessage = async (_, m) => (m?.type === 'get-status' ? status : undefined);
    const adapter = { features: new Set(f16 ? ['shader-f16'] : []), info: {} };
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: { requestAdapter: async () => adapter } });
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (m, ...rest) => {
      if (m?.type === 'get-tab-settings') return settings;
      // model-install, -check and -uninstall never reach the background, so nothing is downloaded or overwritten.
      if (m?.type === 'set-tab-settings' || m?.type?.startsWith('model-')) return undefined;
      return send(m, ...rest);
    };
  }, { settings, status, f16: state !== 'nofp16' && model !== 'compat', compact: args.compact });
  await page.goto(`chrome-extension://${extId}/popup/popup.html`);
  await page.waitForSelector('#tab-default');
  return page;
}

/** Opens the section that holds the row and returns the selectors of the part and its button. */
async function show(page, model, where) {
  if (where === 'banner') return { part: '#separation-banner', button: '#act-download-model' };
  const name = isSplit(model) ? model : 'model';
  if (where === 'advanced') {
    await page.waitForSelector('#advanced-toggle');
    await expand(page, '#advanced-toggle');
    if (isSplit(model)) await expand(page, '#split-toggle');
    return { part: `#${name}-row`, button: `#${name}-btn` };
  }
  await expand(page, '#export-toggle');
  await expand(page, '#export-audio-toggle');
  const value = isSplit(model) || model === 'compat' ? 'mdx' : model;
  await page.click('#export-model');
  await page.click(`#export-model-option-${value}`);
  if (isSplit(model)) await page.setChecked(`#export-split-${model}`, true);
  const prefix = isSplit(model) ? `export-${model}` : 'export-model';
  return { part: `#${prefix}-row`, button: `#${prefix}-btn` };
}

const measure = (page, sel) => page.evaluate(({ part, button }) => {
  const root = document.querySelector(part);
  const btn = document.querySelector(button);
  const box = (e) => e.getBoundingClientRect();
  const rectsOf = (node) => { const g = document.createRange(); g.selectNodeContents(node); return [...g.getClientRects()].filter((r) => r.width > 0); };
  const cut = [];
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (!n.textContent.trim()) continue;
    const bounds = [{ left: 0, right: document.documentElement.clientWidth }];
    let hidden = false; // inside a closed section (the compact banner text)
    for (let e = n.parentElement; e && e !== document.body; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (e !== root && root.contains(e) && box(e).height === 0) hidden = true;
      if (e === root || e.tagName === 'BUTTON' || s.overflowX !== 'visible' || s.overflowY !== 'visible') bounds.push(box(e));
      if (s.textOverflow === 'ellipsis' && e.scrollWidth > e.clientWidth) cut.push(n.textContent);
    }
    if (hidden) continue;
    const inside = (r, b) => r.left >= b.left - 1 && r.right <= b.right + 1 && (b.top === undefined || (r.top >= b.top - 2 && r.bottom <= b.bottom + 2));
    if (rectsOf(n).some((r) => bounds.some((b) => !inside(r, b)))) cut.push(n.textContent);
  }
  const wide = [document.documentElement, root, btn].filter((e) => e && e.scrollWidth > e.clientWidth).map((e) => e.id || e.tagName);
  const tops = new Set();
  if (btn) for (const n of btn.childNodes) if (n.nodeType === 3) for (const r of rectsOf(n)) tops.add(Math.round(r.top));
  const icon = btn?.querySelector('svg') && box(btn.querySelector('svg'));
  return {
    label: btn ? btn.textContent : null,
    lines: tops.size,
    icon: icon ? `${Math.round(icon.width)}x${Math.round(icon.height)}` : null,
    text: document.querySelector(`${part.replace(/-row$/, '')}-text`)?.textContent ?? '',
    bar: !!root.querySelector('[role=progressbar]'),
    uninstall: !!root.querySelector('[id$=-uninstall]'),
    wide,
    cut: [...new Set(cut)],
  };
}, sel);

function problems(m, want) {
  const bad = [];
  if (want.button === null && m.label !== null) bad.push(`unexpected button "${m.label}"`);
  if (want.button) {
    if (m.label === null) bad.push('button not found');
    else {
      if (!want.button.test(m.label)) bad.push(`label is not ${want.button}`);
      if (m.lines !== 1) bad.push(`label on ${m.lines} lines`);
      if (m.icon !== '16x16') bad.push(`icon ${m.icon}, not 16x16`);
    }
  }
  if (want.text && !want.text.test(m.text)) bad.push(`row text "${m.text}" is not ${want.text}`);
  if (want.bar && !m.bar) bad.push('no progress bar');
  if (want.uninstall && !m.uninstall) bad.push('no Uninstall button');
  if (m.wide.length) bad.push(`horizontal overflow in ${m.wide.join(', ')}`);
  if (m.cut.length) bad.push(`text cut off: ${JSON.stringify(m.cut)}`);
  return bad;
}

const count = { PASS: 0, FAIL: 0, SKIP: 0 };
const result = (verdict, name, detail) => { count[verdict]++; console.log(`RESULT ${verdict} ${name}: ${detail}`); };

try {
  ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', // new headless: supports extensions
    headless: true,
    handleSIGINT: false,
    handleSIGTERM: false,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`, '--host-resolver-rules=MAP huggingface.co 127.0.0.1:1'],
  });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const extId = new URL(sw.url()).host;
  await sw.evaluate(() => chrome.storage.session.set({}));

  for (const state of states) for (const model of models) for (const where of places) {
    const combo = `state=${state} model=${model} where=${where} view=${args.compact ? 'compact' : 'normal'}`;
    const skip = skipReason(state, model, where);
    if (skip) { for (const theme of themes) result('SKIP', `${combo} theme=${theme}`, skip); continue; }
    let page;
    let done = 0;
    const file = (theme) => join(out, `${state}-${model}-${where}-${theme}${args.compact ? '-compact' : ''}.png`);
    try {
      page = await open(extId, sw, state, model, where);
      const sel = await show(page, model, where);
      await settle(page, sel.part);
      for (const theme of themes) {
        await page.emulateMedia({ colorScheme: theme });
        await page.locator(sel.part).evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'instant' }));
        await page.waitForTimeout(400); // colour transitions
        const m = await measure(page, sel);
        const box = await page.locator(sel.part).boundingBox();
        const y = Math.max(0, box.y - 20);
        await page.screenshot({ path: file(theme), clip: { x: 0, y, width, height: Math.min(600 - y, box.height + 40) } });
        const bad = problems(m, expected(state, model, where));
        result(bad.length ? 'FAIL' : 'PASS', `${combo} theme=${theme}`, `row=${sel.part} label=${JSON.stringify(m.label)} lines=${m.label === null ? '-' : m.lines} icon=${m.icon ?? '-'} overflow=${m.wide.length ? 'yes' : 'no'} cut=${m.cut.length ? 'yes' : 'no'}${bad.length ? ` | ${bad.join('; ')}` : ''}`);
        done++;
      }
    } catch (e) {
      await page?.screenshot({ path: file('error') }).catch(() => undefined);
      for (const theme of themes.slice(done)) result('FAIL', `${combo} theme=${theme}`, e.message.split('\n').slice(0, 3).join(' '));
    } finally {
      await page?.close();
    }
  }
} finally {
  await cleanup();
}
console.log(`SUMMARY pass=${count.PASS} fail=${count.FAIL} skip=${count.SKIP} screenshots=${out}`);
process.exitCode = count.FAIL ? 1 : 0;
