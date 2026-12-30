import { readFileSync } from 'node:fs';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alwaysOnCause } from '../ml/segmem-ladder';
import type { ContentStatus } from '../shared/messages';
import { MODEL_FORMAT } from '../shared/model-store';

// Record every React root so afterEach can unmount it: each load() re-imports ./popup, and old roots keep polling.
const roots = vi.hoisted(() => [] as { unmount(): void }[]);
vi.mock('react-dom/client', async (orig) => {
  const real = await orig<typeof import('react-dom/client')>();
  return { ...real, createRoot: ((...a: Parameters<typeof real.createRoot>) => { const r = real.createRoot(...a); roots.push(r); return r; }) as typeof real.createRoot };
});

const html = readFileSync('src/popup/popup.html', 'utf8');
const body = /<body[^>]*>([\s\S]*)<\/body>/.exec(html)![1].replace(/<script[\s\S]*?<\/script>/g, '');

const YT = { id: 7, url: 'https://www.youtube.com/watch?v=abcdefghijk' };
const okStatus: ContentStatus = { site: 'youtube', videoFound: true, audio: 'active',
  gain: 1,
  videoDelay: { state: 'off', delayMs: 0 },
};

interface Opts {
  tab?: { id?: number; url?: string };
  stored?: unknown;
  status?: ContentStatus | 'reject';
  /** chrome.storage.local contents (model records) */
  local?: Record<string, unknown>;
}

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const has = (id: string) => document.getElementById(id) !== null;
// A timer lets queued work start; the immediates let React render and run effects after it.
const settle = async () => {
  await new Promise((r) => setTimeout(r, 50));
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
const banner = () => document.getElementById('separation-banner');
/** A Disclosure (Advanced, Split instrumental) is open when its button says so. */
const isOpen = (id: string) => el(`${id}-toggle`).getAttribute('aria-expanded') === 'true';
const tabSeparate = () => el('tab-separate').click();
const tabDefault = () => el('tab-default').click();

/** React tracks the value it last set: write through the prototype setter so the event counts as a user change. */
function input(id: string, v: string): void {
  const e = el<HTMLInputElement>(id);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(e, v);
  e.dispatchEvent(new Event('input', { bubbles: true }));
}
/** Pick an option of a dropdown the way a user does: open it, click the option. */
function choose(id: string, v: string): void {
  el(id).click();
  el(`${id}-option-${v}`).click();
}

const unmountRoots = () => act(async () => { roots.splice(0).forEach((r) => r.unmount()); });

let sendMessage: ReturnType<typeof vi.fn>;

async function load(o: Opts = {}) {
  vi.resetModules();
  document.body.innerHTML = body;
  sendMessage = vi.fn((msg: { type: string }) =>
    Promise.resolve(msg.type === 'get-tab-settings' ? o.stored : undefined),
  );
  vi.stubGlobal('chrome', {
    tabs: {
      query: vi.fn().mockResolvedValue([o.tab ?? YT]),
      sendMessage: vi.fn(() =>
        o.status === 'reject' ? Promise.reject(new Error('no receiver')) : Promise.resolve(o.status ?? okStatus),
      ),
    },
    runtime: { sendMessage },
    storage: { local: { get: vi.fn().mockResolvedValue(o.local ?? {}), set: vi.fn().mockResolvedValue(undefined) }, onChanged: { addListener: vi.fn() } },
  });
  // Animations finish at once, so panels that leave are gone after one settle.
  (await import('motion/react')).MotionGlobalConfig.skipAnimations = true;
  await import('./popup');
  // Ready = skeleton gone, status requested, model records requested (only the separate panel reads them); then let their results render.
  await vi.waitFor(() => {
    expect(document.getElementById('root')!.firstChild).not.toBeNull();
    expect(document.querySelector('[aria-busy]')).toBeNull();
    if ((o.tab ?? YT).url?.startsWith('http')) expect(chrome.tabs.sendMessage).toHaveBeenCalled();
    if (document.querySelector('#panel-separate')) expect(chrome.storage.local.get).toHaveBeenCalled();
  }, { timeout: 5000 });
  await Promise.allSettled([...vi.mocked(chrome.tabs.sendMessage).mock.results, ...vi.mocked(chrome.storage.local.get).mock.results].map((r) => r.value));
  await settle();
}

const sent = () =>
  sendMessage.mock.calls.map((c) => c[0]).filter((m: { type: string }) => m.type === 'set-tab-settings');

// A machine with a GPU (happy-dom has none, which would mean the CPU).
const stubAdapter = (adapter: object | null) => Object.defineProperty(navigator, 'gpu', { configurable: true, writable: true, value: { requestAdapter: async (o?: object) => (o ? null : adapter) } });
beforeEach(() => {
  vi.useRealTimers();
  stubAdapter({ features: new Set(['shader-f16']) });
});
afterEach(async () => {
  await unmountRoots();
  await (window as unknown as { happyDOM: { waitUntilComplete(): Promise<void> } }).happyDOM.waitUntilComplete(); // drain pending popup work while the chrome mock still exists
  localStorage.clear();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});


describe('popup', () => {
  it('disables everything on a non-web tab', async () => {
    await load({ tab: { id: 1, url: 'chrome://extensions/' } });
    for (const e of document.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) {
      expect(e.disabled).toBe(true);
    }
    expect(el('status').textContent).toMatch(/web page/);
  });

  it('shows a placeholder until the tab settings are read, not the defaults', async () => {
    vi.resetModules();
    document.body.innerHTML = body;
    let release!: (v: unknown) => void;
    const send = vi.fn((msg: { type: string }) => (msg.type === 'get-tab-settings' ? new Promise((r) => (release = r)) : Promise.resolve(undefined)));
    vi.stubGlobal('chrome', {
      tabs: { query: vi.fn().mockResolvedValue([YT]), sendMessage: vi.fn().mockResolvedValue(okStatus) },
      runtime: { sendMessage: send },
      storage: { local: { get: vi.fn().mockResolvedValue({}) }, onChanged: { addListener: vi.fn() } },
    });
    (await import('motion/react')).MotionGlobalConfig.skipAnimations = true;
    await import('./popup');
    await settle();
    expect(document.querySelector('[aria-busy=true]')).not.toBeNull();
    expect(has('master')).toBe(false);
    release({ mode: 'separate' });
    await vi.waitFor(() => expect(has('panel-separate')).toBe(true), { timeout: 5000 });
    expect(document.querySelector('[aria-busy=true]')).toBeNull();
    expect(has('panel-separate')).toBe(true); // straight to the stored tab, no flash of Default
  });

  it('disables everything when the tab url is hidden', async () => {
    await load({ tab: { id: 1 } });
    expect(el<HTMLInputElement>('master').disabled).toBe(true);
  });

  it('renders stored settings', async () => {
    await load({ stored: { mode: 'separate', masterPct: 250 } });
    expect(el<HTMLInputElement>('master').value).toBe('18'); // 250 % snaps to the 200 % stop (position 18)
    expect(el<HTMLOutputElement>('master-value').value).toBe('250%');
    expect(el('tab-separate').getAttribute('aria-selected')).toBe('true');
    expect(has('panel-separate')).toBe(true);
  });

  it('the Separate tab and the Separate mode switch send the mode and show its settings, the Default tab hides them', async () => {
    await load({ stored: { mode: 'default', masterPct: 100 } });
    expect(has('panel-separate')).toBe(false);
    el('separate-mode').click();
    await settle();
    expect(has('panel-separate')).toBe(true);
    expect(sent().at(-1)).toMatchObject({ tabId: 7, settings: { mode: 'separate' } });
    tabDefault();
    await settle();
    expect(has('panel-separate')).toBe(false);
    expect(sent().at(-1).settings.mode).toBe('default');
    tabSeparate();
    await settle();
    expect(sent().at(-1).settings.mode).toBe('separate');
  });

  it('slider input sends a clamped masterPct', async () => {
    await load();
    input('master', '9999');
    await settle();
    expect(sent().at(-1).settings.masterPct).toBe(600);
    input('master', '-40');
    await settle();
    expect(sent().at(-1).settings.masterPct).toBe(0);
    expect(el<HTMLOutputElement>('master-value').value).toBe('0%');
  });

  it('slider has 100 % in the middle and uses 5/10/100 steps', async () => {
    await load();
    expect(el<HTMLInputElement>('master').value).toBe('15');
    const at = async (pos: number) => {
      input('master', String(pos));
      await settle();
      return sent().at(-1).settings.masterPct;
    };
    expect(await at(1)).toBe(5);
    expect(await at(10)).toBe(50);
    expect(await at(11)).toBe(60);
    expect(await at(15)).toBe(100);
    expect(await at(16)).toBe(200); // one arrow key above 100 % takes one stop
    expect(await at(17)).toBe(100); // and one back
    expect(await at(30)).toBe(600);
  });

  it('Global Volume Reset sends 100', async () => {
    await load({ stored: { masterPct: 400 } });
    el('master-reset').click();
    await settle();
    expect(sent().at(-1).settings.masterPct).toBe(100);
    expect(el<HTMLOutputElement>('master-value').value).toBe('100%');
  });

  describe('compact view', () => {
    it('hides the presets and the banner text, and is remembered', async () => {
      await load({ stored: { mode: 'separate' }, status: { ...okStatus, separation: { state: 'on', latency: { engine: 'ml', processingMs: 1949 }, choice: { state: 'on' } } } as unknown as ContentStatus });
      expect(has('preset-karaoke')).toBe(true);
      expect(banner()!.textContent).toMatch(/audio delay/);
      el('compact-toggle').click();
      await settle();
      expect(el('compact-toggle').getAttribute('aria-pressed')).toBe('true');
      expect(has('preset-karaoke')).toBe(false);
      expect(banner()!.textContent).toBe('Separating live'); // the title stays, the detail goes
      expect(has('vocal')).toBe(true); // the controls stay
      await load({ stored: { mode: 'separate' } });
      expect(has('preset-karaoke')).toBe(false);
      el('compact-toggle').click();
      await settle();
      expect(has('preset-karaoke')).toBe(true);
    });

    it('is not offered when the page has no All Mixer!', async () => {
      await load({ status: 'reject' });
      expect(has('compact-toggle')).toBe(false);
    });
  });

  it('Global Volume is on the Separate tab too', async () => {
    await load({ stored: { mode: 'separate', masterPct: 400 } });
    el('master-reset').click();
    await settle();
    expect(sent().at(-1).settings).toMatchObject({ mode: 'separate', masterPct: 100 });
  });

  it('has no separation-quality selector, only the ML model dropdown', async () => {
    await load({ stored: { mode: 'separate', separationQuality: 'light' } });
    expect(has('separation-quality')).toBe(false);
    expect(document.querySelectorAll('select')).toHaveLength(0);
    expect(document.querySelectorAll('#advanced [role=combobox]')).toHaveLength(2); // model and GPU
  });

  describe('model dropdown', () => {
    const trigger = () => el('ml-model');
    const values = () => [...document.querySelectorAll<HTMLElement>('#ml-model-list [role=option]')].map((o) => o.dataset.value);
    const key = (k: string) => trigger().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));

    it('shows the stored model and sends a change', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'duality' } });
      expect(trigger().textContent).toMatch(/High quality/);
      expect(trigger().textContent).not.toMatch(/Best Karaoke/);
      expect(values()).toEqual(['mdx', 'duality', 'deux', 'sw']);
      expect(el('ml-model-option-duality').getAttribute('aria-selected')).toBe('true');
      choose('ml-model', 'mdx');
      await settle();
      expect(sent().at(-1).settings.mlModel).toBe('mdx');
      expect(trigger().textContent).toMatch(/Fast \(Default\)/);
      expect(trigger().getAttribute('aria-expanded')).toBe('false');
    });

    it('opens on click and closes on Escape, an outside press, or choosing the same model', async () => {
      await load({ stored: { mode: 'separate' } });
      expect(trigger().getAttribute('aria-expanded')).toBe('false');
      trigger().click();
      await settle();
      expect(trigger().getAttribute('aria-expanded')).toBe('true');
      key('Escape');
      await settle();
      expect(trigger().getAttribute('aria-expanded')).toBe('false');
      trigger().click();
      await settle();
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      await settle();
      expect(trigger().getAttribute('aria-expanded')).toBe('false');
      const before = sent().length;
      choose('ml-model', 'mdx'); // already the model: no message
      await settle();
      expect(sent()).toHaveLength(before);
      expect(trigger().getAttribute('aria-expanded')).toBe('false');
    });

    it('works from the keyboard: arrows move, Enter picks', async () => {
      await load({ stored: { mode: 'separate' } });
      key('ArrowDown'); // opens on the current model (Default)
      await settle();
      key('ArrowDown');
      await settle();
      expect(trigger().getAttribute('aria-activedescendant')).toBe('ml-model-option-duality');
      trigger().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
      await settle();
      expect(sent().at(-1).settings.mlModel).toBe('duality');
    });
  });
  describe('advanced section', () => {
    const adv = () => el('advanced');
    it('holds the model and delay controls and is closed by default', async () => {
      await load({ stored: { mode: 'separate' } });
      expect(isOpen('advanced')).toBe(false);
      for (const id of ['ml-model', 'ml-gpu', 'chunk-row', 'ml-delay']) expect(adv().contains(el(id))).toBe(true);
      expect(adv().contains(el('vocal'))).toBe(false);
    });
    it('opens by itself when a non-default model is in use', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'deux' } });
      expect(isOpen('advanced')).toBe(true);
    });
    it('remembers being opened', async () => {
      await load({ stored: { mode: 'separate' } });
      el('advanced-toggle').click();
      await settle();
      await load({ stored: { mode: 'separate' } });
      expect(isOpen('advanced')).toBe(true);
    });
  });

  describe('chunk length', () => {
    it('is shown for every model, as a slider in 1 s steps whose range follows the model', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'mdx' } });
      expect(has('chunk-row')).toBe(true);
      choose('ml-model', 'duality');
      await settle();
      expect(has('chunk-row')).toBe(true);
      const slider = el<HTMLInputElement>('ml-delay');
      expect([slider.min, slider.max, slider.step, slider.value]).toEqual(['3', '10', '1', '3']);
      expect(slider.disabled).toBe(false);
      expect(el<HTMLOutputElement>('ml-delay-value').value).toBe('3 s');
      choose('ml-model', 'deux');
      await settle();
      expect([slider.min, slider.max]).toEqual(['3', '10']);
      choose('ml-model', 'mdx');
      await settle();
      expect([slider.min, slider.max]).toEqual(['2', '4']);
      expect(has('ml-auto')).toBe(false);
    });

    it('hint shows the delay in use with 2 decimals while ML runs, and only the plain text otherwise', async () => {
      const st = (state: string, engine: string, ms: number, choice: object) =>
        ({ ...okStatus, separation: { state, latency: { engine, processingMs: ms }, choice } }) as unknown as ContentStatus;
      await load({ stored: { mode: 'separate' }, status: st('on', 'ml', 3510.4, { state: 'on' }) });
      expect(el('ml-delay-hint').textContent).toBe('Now using 3.51 s. More audio delay gives more quality but uses more GPU.');
      await unmountRoots();
      await load({ stored: { mode: 'separate' }, status: st('loading', 'ml', 0, { state: 'warming' }) });
      expect(el('ml-delay-hint').textContent).toBe('More audio delay gives more quality but uses more GPU.');
      await unmountRoots();
      await load({ stored: { mode: 'separate' }, status: st('on', 'bypass', 0, { state: 'on' }) });
      expect(el('ml-delay-hint').textContent).toBe('More audio delay gives more quality but uses more GPU.');
    });

    it('dragging only moves the label; Apply sends the delay limit once', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'duality', mlDelayS: 4 } });
      const before = sent().length;
      input('ml-delay', '7');
      await settle();
      expect(el<HTMLOutputElement>('ml-delay-value').value).toBe('7 s');
      expect(sent()).toHaveLength(before);
      expect(el<HTMLButtonElement>('ml-delay-apply').disabled).toBe(false);
      el('ml-delay-apply').click();
      await settle();
      expect(sent().at(-1).settings.mlDelayS).toBe(7);
      expect(el<HTMLButtonElement>('ml-delay-apply').disabled).toBe(true);
      expect(sent()).toHaveLength(before + 1);
    });
  });

  describe('model download', () => {
    const files = { 'duality.onnx': 100 * 2 ** 20, 'duality-meta.json': 1000 };
    const dfiles = { 'deux-mem.onnx': 50 * 2 ** 20, 'deux-mem-meta.json': 1000 };
    const remote = (version: number, f: Record<string, number> = files) => ({ format: MODEL_FORMAT, version, files: f, checkedAt: 0 });
    const installedV1 = { format: MODEL_FORMAT, version: 1, files };

    it('without a usable GPU offers the fp32 Default whatever model is stored, and stores nothing', async () => {
      stubAdapter(null);
      await load({ stored: { mode: 'separate', mlModel: 'duality', splitInstrumental: true } });
      await vi.waitFor(() => expect(document.body.textContent).toContain('Fast (Default'));
      expect(document.body.textContent).not.toContain('High quality is a one-time download');
      expect(sent().filter((m) => m.settings?.mlModel !== undefined && m.settings.mlModel !== 'duality')).toEqual([]);
    });
    it('is hidden for the default model and shown for a downloadable one', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'mdx' } });
      expect(has('model-row')).toBe(false);
      choose('ml-model', 'duality');
      await settle();
      expect(has('model-row')).toBe(true);
    });

    it('offers a download when the model is missing and asks the background to install that model', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'duality' }, local: { 'modelRemote.duality-mem': remote(1) } });
      expect(el('model-text').textContent).toBe('High quality is a one-time download.');
      expect(el('model-btn').textContent).toBe('Download (100 MB)');
      el<HTMLButtonElement>('model-btn').click();
      expect(sendMessage).toHaveBeenCalledWith({ type: 'model-install', id: 'duality' });
    });

    it('leaves the size off the button while it is not known', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'duality' } });
      expect(el('model-text').textContent).toBe('High quality is a one-time download.');
      expect(el('model-btn').textContent).toBe('Download');
    });

    it('shows the state of the selected model (Best Vocal = deux)', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'deux' }, local: { 'modelInstalled.duality': installedV1, 'modelRemote.deux-mem': remote(1, dfiles) } });
      expect(el('model-text').textContent).toBe('Best Vocal is a one-time download.');
      expect(el('model-btn').textContent).toBe('Download (50 MB)');
      el<HTMLButtonElement>('model-btn').click();
      expect(sendMessage).toHaveBeenCalledWith({ type: 'model-install', id: 'deux' });
    });

    it('asks the background to look for newer models when the popup opens', async () => {
      await load({ stored: { mode: 'separate' } });
      expect(sendMessage).toHaveBeenCalledWith({ type: 'model-check' });
    });

    it('shows download progress without a button', async () => {
      await load({
        stored: { mode: 'separate', mlModel: 'duality' },
        local: { 'modelRemote.duality-mem': remote(1), 'modelProgress.duality-mem': { phase: 'downloading', version: 1, done: 50 * 2 ** 20, total: 100 * 2 ** 20, at: Date.now() } },
      });
      expect(el('model-text').textContent).toMatch(/Downloading… 50% \(50 MB of 100 MB\)/);
      expect(has('model-btn')).toBe(false);
      const bar = el('model-row').querySelector('[role=progressbar]')!;
      expect(bar.getAttribute('aria-valuenow')).toBe('50');
    });

    it('shows no progress bar when nothing is downloading', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'duality' }, local: { 'modelRemote.duality-mem': remote(1) } });
      expect(el('model-row').querySelector('[role=progressbar]')).toBeNull();
    });

    it('shows an update button even when the default model is selected', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'mdx' }, local: { 'modelInstalled.duality': installedV1, 'modelRemote.duality-mem': remote(2) } });
      expect(has('model-row')).toBe(true);
      expect(el('model-text').textContent).toMatch(/Update available: High quality model v2/);
      expect(el('model-btn').textContent).toBe('Update');
    });

    it('says installed when up to date', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'duality' }, local: { 'modelInstalled.duality-mem': installedV1, 'modelRemote.duality-mem': remote(1) } });
      expect(el('model-text').textContent).toBe('High quality model v1 installed.');
      expect(has('model-btn')).toBe(false);
      expect(el('model-uninstall').textContent).toBe('Uninstall model');
    });
  });

  describe('split instrumental', () => {
    const dfiles = { 'drums.onnx': 41 * 2 ** 20 };
    const dremote = { format: MODEL_FORMAT, version: 1, files: dfiles, checkedAt: 0 };
    const sepSplit = (extra: Record<string, unknown> = {}) => ({ mode: 'separate', splitInstrumental: true, ...extra });

    it('is off by default: the Drums and Others sliders are hidden and the drum model row too', async () => {
      await load({ stored: { mode: 'separate' } });
      expect(el<HTMLInputElement>('split-on').checked).toBe(false);
      expect(has('split-mix')).toBe(false);
      expect(has('drums-row')).toBe(false);
      expect(isOpen('split')).toBe(false);
    });

    it('opens by itself when the split is on, and shows the Drums and Others sliders with their values', async () => {
      await load({ stored: sepSplit({ drumsPct: 60, othersPct: 40 }) });
      expect(isOpen('advanced')).toBe(true);
      expect(isOpen('split')).toBe(true);
      expect(el<HTMLInputElement>('split-on').checked).toBe(true);
      expect(has('split-mix')).toBe(true);
      expect(el<HTMLInputElement>('drums').value).toBe('60');
      expect(el<HTMLOutputElement>('drums-value').value).toBe('60%');
      expect(el<HTMLInputElement>('others').value).toBe('40');
    });

    it('the switch sends the setting and leaves the delay limit alone', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'duality', mlDelayS: 3 } });
      el('split-on').click();
      await settle();
      expect(sent().at(-1).settings).toMatchObject({ splitInstrumental: true, mlDelayS: 3 });
      expect(has('split-mix')).toBe(true);
      el('split-on').click();
      await settle();
      expect(sent().at(-1).settings.splitInstrumental).toBe(false);
    });

    it('the Drums and Others sliders send their gains', async () => {
      await load({ stored: sepSplit() });
      for (const [id, key, v] of [['drums', 'drumsPct', '40'], ['others', 'othersPct', '30']] as const) {
        input(id, v);
        await settle();
        expect(sent().at(-1).settings[key]).toBe(Number(v));
      }
    });

    it('offers the drum model download while the split is on, and asks the background for it', async () => {
      await load({ stored: sepSplit(), local: { 'modelRemote.drums': dremote } });
      expect(has('drums-row')).toBe(true);
      expect(el('drums-text').textContent).toBe('Drum split is a one-time download.');
      expect(el('drums-btn').textContent).toBe('Download (41 MB)');
      el<HTMLButtonElement>('drums-btn').click();
      expect(sendMessage).toHaveBeenCalledWith({ type: 'model-install', id: 'drums' });
      expect(has('model-row')).toBe(false); // the Model row is for the Model menu
    });

    it('says installed, and stays hidden with the split off unless an update is on offer', async () => {
      const inst = { format: MODEL_FORMAT, version: 1, files: dfiles };
      await load({ stored: sepSplit(), local: { 'modelInstalled.drums': inst, 'modelRemote.drums': dremote } });
      expect(el('drums-text').textContent).toBe('Drum split model v1 installed.');
      expect(has('drums-btn')).toBe(false);
      await load({ stored: { mode: 'separate' }, local: { 'modelInstalled.drums': inst, 'modelRemote.drums': dremote } });
      expect(has('drums-row')).toBe(false);
      await load({ stored: { mode: 'separate' }, local: { 'modelInstalled.drums': inst, 'modelRemote.drums': { ...dremote, version: 2 } } });
      expect(has('drums-row')).toBe(true);
      expect(el('drums-btn').textContent).toBe('Update');
    });

    it('a GPU without shader-f16 offers the fp32 Fast (Default) download, and says the other models are not supported', async () => {
      vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { gpu: { requestAdapter: async () => ({ features: new Set() }) } }));
      const cremote = { format: MODEL_FORMAT, version: 1, files: { 'compat-mdx.onnx': 30 * 2 ** 20, 'compat-vocals.onnx': 39 * 2 ** 20 }, checkedAt: 0 };
      await load({ stored: { mode: 'separate' }, local: { 'modelRemote.compat': cremote } });
      await settle();
      expect(el('model-text').textContent).toBe('This GPU has no fp16 support. The Fast (Default) model for it is a one-time download.');
      expect(el('model-btn').textContent).toBe('Download (69 MB)');
      el<HTMLButtonElement>('model-btn').click();
      expect(sendMessage).toHaveBeenCalledWith({ type: 'model-install', id: 'compat' });
      await load({ stored: { mode: 'separate', mlModel: 'deux' }, local: { 'modelRemote.compat': cremote } });
      await settle();
      expect(el('model-text').textContent).toMatch(/Best Vocal is not supported on this GPU/);
      expect(has('model-btn')).toBe(false);
    });

    describe('on a GPU without shader-f16, which cannot run Guitar split', () => {
      const gfiles = { 'guitar.onnx': 45 * 2 ** 20 };
      const gremote = { format: MODEL_FORMAT, version: 2, files: gfiles, checkedAt: 0 };
      const installed = (version: number) => ({ format: MODEL_FORMAT, version, files: gfiles });
      const gprogress = () => ({ phase: 'downloading', version: 2, done: 45 * 2 ** 19, total: 45 * 2 ** 20, at: Date.now() });
      const NO = 'Guitar split is not supported on this GPU (no fp16). Turn it off to separate.';
      const loadNoF16 = async (o: Opts) => {
        vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { gpu: { requestAdapter: async () => ({ features: new Set() }) } }));
        await load(o);
        await settle();
      };

      it.each([
        ['missing', {}, false],
        ['after a failed download', { 'modelProgress.guitar': { phase: 'error', version: 2, done: 0, total: 2, at: 0, error: 'offline' } }, false],
        ['installed', { 'modelInstalled.guitar': installed(2) }, true],
        ['installed with an update on offer', { 'modelInstalled.guitar': installed(1) }, true],
      ])('%s: says so, offers no button, and can uninstall only what is installed', async (_name, local, canUninstall) => {
        await loadNoF16({ stored: { mode: 'separate', splitGuitar: true }, local: { 'modelRemote.guitar': gremote, ...local } });
        expect(el('guitar-text').textContent).toBe(NO);
        expect(has('guitar-btn')).toBe(false);
        expect(has('guitar-uninstall')).toBe(canUninstall);
        if (!canUninstall) return;
        el('guitar-uninstall').click();
        expect(sendMessage).toHaveBeenCalledWith({ type: 'model-uninstall', id: 'guitar' });
      });

      it('the switch turns it off and the row goes away, also with an update on offer', async () => {
        await loadNoF16({ stored: { mode: 'separate', splitGuitar: true }, local: { 'modelRemote.guitar': gremote, 'modelInstalled.guitar': installed(1) } });
        expect(el<HTMLInputElement>('split-guitar').disabled).toBe(false);
        el('split-guitar').click();
        await settle();
        expect(sent().at(-1).settings.splitGuitar).toBe(false);
        expect(has('guitar-row')).toBe(false);
        await loadNoF16({ stored: { mode: 'separate' }, local: { 'modelRemote.guitar': gremote, 'modelInstalled.guitar': installed(1) } });
        expect(has('guitar-row')).toBe(false);
      });

      it('a running download keeps its progress bar, split on or off', async () => {
        const local = { 'modelRemote.guitar': gremote, 'modelProgress.guitar': gprogress() };
        await loadNoF16({ stored: { mode: 'separate', splitGuitar: true }, local });
        expect(el('guitar-text').textContent).toBe(NO);
        expect(el('guitar-row').querySelector('[role=progressbar]')!.getAttribute('aria-valuenow')).toBe('50');
        await loadNoF16({ stored: { mode: 'separate' }, local: { ...local, 'modelProgress.guitar': gprogress() } });
        expect(el('guitar-text').textContent).toMatch(/^Downloading… 50%/);
        expect(el('guitar-row').querySelector('[role=progressbar]')).not.toBeNull();
      });

      it.each([true, false])('the banner does not offer the guitar download (split on: %s)', async (splitGuitar) => {
        const status = { ...okStatus, separation: { state: 'on', latency: { engine: 'bypass', processingMs: 0 }, choice: { state: 'unavailable', cause: 'the Guitar split model is not downloaded' } } } as ContentStatus;
        await loadNoF16({ stored: { mode: 'separate', splitGuitar }, status, local: { 'modelRemote.guitar': gremote } });
        expect(banner()).not.toBeNull();
        expect(has('act-download-model')).toBe(false);
        expect(has('wanted-row')).toBe(false);
        expect(has('guitar-row')).toBe(splitGuitar);
      });

      it('Export says the same, with no button', async () => {
        await loadNoF16({ stored: { mode: 'separate' }, local: { 'modelRemote.guitar': gremote } });
        el('export-toggle').click();
        await settle();
        el('export-audio-toggle').click();
        await settle();
        el('export-split-guitar').click();
        await settle();
        expect(el('export-guitar-text').textContent).toBe(NO);
        expect(has('export-guitar-btn')).toBe(false);
        el('export-split-guitar').click();
        await settle();
        expect(has('export-guitar-row')).toBe(false);
      });

      it('still offers the drum model download', async () => {
        await loadNoF16({ stored: sepSplit(), local: { 'modelRemote.drums': dremote } });
        expect(el('drums-text').textContent).toBe('Drum split is a one-time download.');
        expect(el('drums-btn').textContent).toBe('Download (41 MB)');
      });
    });

    it('with shader-f16 an installed guitar model offers its update even with the split off', async () => {
      const files = { 'guitar.onnx': 45 * 2 ** 20 };
      await load({ stored: { mode: 'separate' }, local: { 'modelInstalled.guitar': { format: MODEL_FORMAT, version: 1, files }, 'modelRemote.guitar': { format: MODEL_FORMAT, version: 2, files, checkedAt: 0 } } });
      expect(el('guitar-btn').textContent).toBe('Update');
    });

    it('the Guitar switch has its own slider, model row and download; Drums and Guitar can be on together', async () => {
      const gremote = { format: MODEL_FORMAT, version: 1, files: { 'guitar.onnx': 45 * 2 ** 20, 'guitar-meta.json': 19000 }, checkedAt: 0 };
      await load({ stored: { mode: 'separate' }, local: { 'modelRemote.guitar': gremote } });
      expect(el<HTMLInputElement>('split-guitar').checked).toBe(false);
      expect(has('guitar-row')).toBe(false);
      expect(has('split-mix')).toBe(false);
      el('split-guitar').click();
      await settle();
      expect(sent().at(-1).settings).toMatchObject({ splitGuitar: true, splitInstrumental: false });
      expect(has('split-mix')).toBe(true);
      expect(el('guitar-text').textContent).toBe('Guitar split is a one-time download.');
      expect(el('guitar-btn').textContent).toBe('Download (45 MB)');
      expect(has('drums-row')).toBe(false);
      el<HTMLButtonElement>('guitar-btn').click();
      expect(sendMessage).toHaveBeenCalledWith({ type: 'model-install', id: 'guitar' });
      expect(has('model-row')).toBe(false); // not a Model menu entry
      await load({ stored: sepSplit({ splitGuitar: true, drumsPct: 60, guitarPct: 20 }), local: { 'modelRemote.guitar': gremote, 'modelRemote.drums': dremote } });
      expect(isOpen('split')).toBe(true);
      expect(has('drums-row') && has('guitar-row')).toBe(true);
      expect(el<HTMLInputElement>('drums').value).toBe('60');
      expect(el<HTMLInputElement>('guitar').value).toBe('20');
    });

    it('the Guitar slider sends its gain, and the guitar switch alone opens the split section', async () => {
      await load({ stored: { mode: 'separate', splitGuitar: true } });
      expect(isOpen('split')).toBe(true);
      input('guitar', '35');
      await settle();
      expect(sent().at(-1).settings.guitarPct).toBe(35);
    });

    describe('Best Instrumental (all stems)', () => {
      const swFiles = { 'sw-mem.onnx': 343 * 2 ** 20, 'sw-mem-meta.json': 13000 };
      const sw = (extra: Record<string, unknown> = {}) => ({ mode: 'separate', mlModel: 'sw', ...extra });

      it('is the fourth Model entry and has its own download row', async () => {
        await load({ stored: sw(), local: { 'modelRemote.sw-mem': { format: MODEL_FORMAT, version: 1, files: swFiles, checkedAt: 0 } } });
        expect(el('ml-model').textContent).toMatch(/Best Instrumental/);
        expect(el('model-text').textContent).toBe('Best Instrumental is a one-time download.');
      expect(el('model-btn').textContent).toBe('Download (343 MB)');
        el<HTMLButtonElement>('model-btn').click();
        expect(sendMessage).toHaveBeenCalledWith({ type: 'model-install', id: 'sw' });
      });

      it('shows a slider for the drums, guitar, bass, piano and others, and each sends its gain', async () => {
        await load({ stored: sw({ bassPct: 20, pianoPct: 30 }) });
        expect(has('split-mix')).toBe(true);
        expect(el<HTMLInputElement>('bass').value).toBe('20');
        expect(el<HTMLInputElement>('piano').value).toBe('30');
        for (const [id, key, v] of [['drums', 'drumsPct', '40'], ['guitar', 'guitarPct', '50'], ['bass', 'bassPct', '60'], ['piano', 'pianoPct', '70'], ['others', 'othersPct', '80']] as const) {
          input(id, v);
          await settle();
          expect(sent().at(-1).settings[key]).toBe(Number(v));
        }
      });

      it('the Drums and Guitar switches are not available: the Split section says why instead', async () => {
        await load({ stored: sw({ splitInstrumental: true, splitGuitar: true }), local: { 'modelRemote.drums': dremote } });
        expect(has('split-on')).toBe(false);
        expect(has('split-guitar')).toBe(false);
        expect(has('drums-row')).toBe(false);
        expect(el('split-all').textContent).toMatch(/already splits the drums, guitar, bass and piano/);
      });

      it('the Split section has a Best Instrumental Model button that switches to this model, and none once it is on', async () => {
        await load({ stored: { mode: 'separate', splitInstrumental: true } });
        expect(el('split-focus-model').textContent).toBe('Best Instrumental Model');
        el('split-focus-model').click();
        await settle();
        expect(sent().at(-1).settings.mlModel).toBe('sw');
        expect(has('split-focus-model')).toBe(false);
      });

      it('the bass and piano sliders are only there with this model', async () => {
        await load({ stored: { mode: 'separate', splitInstrumental: true, splitGuitar: true } });
        expect(has('bass')).toBe(false);
        expect(has('piano')).toBe(false);
      });

      it('Reset puts the bass and piano back to 100% too', async () => {
        await load({ stored: sw({ bassPct: 10, pianoPct: 20, drumsPct: 30 }) });
        el('preset-reset').click();
        await settle();
        expect(sent().at(-1).settings).toMatchObject({ bassPct: 100, pianoPct: 100, drumsPct: 100, guitarPct: 100, othersPct: 100 });
      });
    });

    it('there is no stem dropdown and no guitar note', async () => {
      await load({ stored: sepSplit({ splitGuitar: true }) });
      expect(has('split-model')).toBe(false);
      expect(has('guitar-note')).toBe(false);
    });
  });

  it('shows the waiting-for-gesture hint', async () => {
    await load({ status: { ...okStatus, audio: 'waiting-for-gesture' } });
    expect(el('status').textContent).toMatch(/Click anywhere/);
  });

  it('shows audio errors', async () => {
    await load({ status: { ...okStatus, audio: 'error', error: 'boom' } });
    expect(el('status').textContent).toBe('Audio error: boom');
  });

  it('asks for a reload when there is no content script, and offers no Separate mode', async () => {
    await load({ status: 'reject' });
    expect(el('status').textContent).toMatch(/Reload this tab/);
    expect(has('separate-mode')).toBe(false);
    expect(has('tab-separate')).toBe(false);
  });

  describe('pitch', () => {
    const value = (id: string) => el<HTMLOutputElement>(`${id}-value`).textContent;

    it('the Default tab steps the global pitch with − and +, within ±6', async () => {
      await load();
      expect(value('pitch')).toBe('0');
      el('pitch-up').click();
      await settle();
      expect(sent().at(-1).settings.pitch).toBe(1);
      expect(value('pitch')).toBe('+1');
      el('pitch-down').click();
      await settle();
      el('pitch-down').click();
      await settle();
      expect(sent().at(-1).settings.pitch).toBe(-1);
      expect(value('pitch')).toBe('−1');
      await load({ stored: { pitch: 6 } });
      expect(el<HTMLButtonElement>('pitch-up').disabled).toBe(true);
    });

    it('in the Separate tab the "Pitch/Reverb/EQ" section sits between the presets and Advanced', async () => {
      await load({ stored: { mode: 'separate' } });
      const follows = (a: HTMLElement, b: HTMLElement) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      expect(follows(el('preset-karaoke'), el('fx'))).toBe(true);
      expect(follows(el('fx'), el('advanced'))).toBe(true);
    });

    it('the Default tab has a closed "Pitch/Reverb/EQ" section under the Global volume that holds the pitch, reverb and EQ', async () => {
      await load();
      const section = el('fx');
      expect(el('master').closest('.mx-row')!.contains(section)).toBe(true);
      expect(isOpen('fx')).toBe(false);
      expect(el('fx-body').inert).toBe(true);
      expect(section.querySelector('button')!.textContent).toBe('Pitch/Reverb/EQ');
      for (const id of ['pitch-up', 'reverb', 'eq-low', 'eq-mid', 'eq-high']) expect(section.contains(el(id))).toBe(true);
      el('fx-toggle').click();
      await settle();
      expect(isOpen('fx')).toBe(true);
      expect(el('fx-body').inert).toBe(false);
    });

    it('the Default tab puts the global pitch under the Global volume, out of the section, when pitch is split', async () => {
      await load({ stored: { pitchSplit: true } });
      expect(el('fx').querySelector('[id^="pitch"]')).toBeNull();
      expect(el('master').closest('.mx-row')!.lastElementChild).toBe(el('fx'));
      expect(el('pitch-label').parentElement!.nextElementSibling).toBe(el('fx'));
      expect(el('fx').contains(el('reverb'))).toBe(true);
    });

    it('a note in the section says where the pitch went while "Change pitch separately" is on', async () => {
      await load({ stored: { mode: 'separate', pitchSplit: true } });
      expect(el('fx').contains(el('fx-note'))).toBe(true);
      expect(el('fx-note').textContent).toBe('Pitch is set under each volume above.');
      await load({ stored: { pitchSplit: true } });
      expect(el('fx-note').textContent).toBe('Pitch is set under the volume above.');
      await load({ stored: { mode: 'separate' } });
      expect(has('fx-note')).toBe(false);
    });

    it('the Separate tab section is closed, holds the global pitch with reverb and EQ, and no stem steppers until "Change pitch separately"', async () => {
      await load({ stored: { mode: 'separate', pitch: 2 } });
      const section = el('fx');
      expect(isOpen('fx')).toBe(false);
      for (const id of ['pitch-up', 'reverb', 'eq-low', 'eq-mid', 'eq-high']) expect(section.contains(el(id))).toBe(true);
      expect(el('master').closest('.mx-row')!.contains(el('pitch-up'))).toBe(false);
      expect(has('vocal-pitch-up')).toBe(false);
      expect(el<HTMLInputElement>('pitch-split').checked).toBe(false);
    });

    it('"Change pitch separately" starts both stems at the global pitch and moves every stepper out of the section, under the volumes', async () => {
      await load({ stored: { mode: 'separate', pitch: 2 } });
      el('pitch-split').click();
      await settle();
      expect(sent().at(-1).settings).toMatchObject({ pitchSplit: true, vocalPitch: 2, instrPitch: 2 });
      for (const [stem, id] of [['vocal', 'vocal-pitch'], ['instrumental', 'instrumental-pitch']]) {
        const row = el(stem).closest('.mx-row')!;
        expect(el(`${id}-up`).closest('.mx-row')).toBe(row);
        expect(row.lastElementChild).toBe(el(`${id}-up`).closest('[role="group"]')!.parentElement);
        expect(el('fx').contains(el(`${id}-up`))).toBe(false);
      }
      expect(el<HTMLButtonElement>('pitch-up').disabled).toBe(true);
      expect(el('master').closest('.mx-row')!.contains(el('pitch-up'))).toBe(true);
      expect(el('fx').querySelector('[id^="pitch"]')).toBeNull();
      expect(el('fx').contains(el('reverb'))).toBe(true);
      el('vocal-pitch-down').click();
      el('instrumental-pitch-up').click();
      await settle();
      expect(sent().at(-1).settings).toMatchObject({ pitch: 2, vocalPitch: 1, instrPitch: 3 });
      expect(value('vocal-pitch')).toBe('+1');
      el('pitch-split').click();
      await settle();
      expect(sent().at(-1).settings.pitchSplit).toBe(false);
      expect(has('vocal-pitch-up')).toBe(false);
      expect(el('fx').contains(el('pitch-up'))).toBe(true);
    });
  });

  describe('Separate tab', () => {
    const sep = (state: 'loading' | 'on' | 'error', extra: object = {}, engine = 'ml', processingMs = 120.2) =>
      ({ ...okStatus, separation: { state, latency: { engine, processingMs }, ...extra } }) as unknown as ContentStatus;
    const drag = async (id: string, v: string) => {
      input(id, v);
      await settle();
    };
    const pressed = () =>
      [...document.querySelectorAll('.presets button')].filter((b) => b.getAttribute('aria-pressed') === 'true').map((b) => b.id);
    const kind = () => banner()?.dataset.kind;
    const live = (ms: number) => sep('on', { choice: { state: 'on' } }, 'ml', ms);

    it('sliders are enabled and send vocalPct / instrumentalPct', async () => {
      await load({ stored: { mode: 'separate' } });
      expect(el<HTMLInputElement>('vocal').disabled).toBe(false);
      await drag('vocal', '25');
      expect(sent().at(-1).settings.vocalPct).toBe(25);
      expect(el<HTMLOutputElement>('vocal-value').value).toBe('25%');
      await drag('instrumental', '9999');
      expect(sent().at(-1).settings).toMatchObject({ vocalPct: 25, instrumentalPct: 100 });
    });

    it.each([
      ['preset-karaoke', 0, 100],
      ['preset-half-karaoke', 50, 100],
      ['preset-acappella', 100, 0],
      ['preset-reset', 100, 100],
    ])('%s sets %i / %i and is aria-pressed', async (id, v, i) => {
      await load({ stored: { mode: 'separate', vocalPct: 70, instrumentalPct: 70 } });
      expect(pressed()).toEqual([]);
      el(id).click();
      await settle();
      expect(sent().at(-1).settings).toMatchObject({ vocalPct: v, instrumentalPct: i });
      expect(pressed()).toEqual([id]);
    });

    it('has no backing slider and no Karaoke+Backing preset', async () => {
      await load({ stored: { mode: 'separate', mlModel: 'mdx' } });
      expect(has('backing')).toBe(false);
      expect([...document.querySelectorAll('.presets button')].map((b) => b.id)).toEqual(['preset-karaoke', 'preset-half-karaoke', 'preset-acappella', 'preset-reset']);
    });

    it('the Reset preset also puts Drums and Others back to 100%', async () => {
      await load({ stored: { mode: 'separate', splitInstrumental: true, drumsPct: 40, othersPct: 30, masterPct: 300 } });
      el('preset-reset').click();
      await settle();
      expect(sent().at(-1).settings).toMatchObject({ drumsPct: 100, othersPct: 100, masterPct: 300 });
      el('preset-karaoke').click();
      await settle();
      expect(sent().at(-1).settings).toMatchObject({ vocalPct: 0, drumsPct: 100 });
    });

    describe('undo after a preset', () => {
      it('offers Undo that restores the levels the preset replaced', async () => {
        await load({ stored: { mode: 'separate', vocalPct: 70, instrumentalPct: 40, drumsPct: 100, othersPct: 100 } });
        expect(has('preset-undo')).toBe(false);
        el('preset-karaoke').click();
        await settle();
        expect(sent().at(-1).settings).toMatchObject({ vocalPct: 0, instrumentalPct: 100 });
        el('preset-undo').click();
        await settle();
        expect(sent().at(-1).settings).toMatchObject({ vocalPct: 70, instrumentalPct: 40 });
        await vi.waitFor(() => expect(has('preset-undo')).toBe(false));
      });

      it('is not offered when the preset changes nothing, and goes away when a slider moves', async () => {
        await load({ stored: { mode: 'separate' } }); // already 100 / 100
        el('preset-reset').click();
        await settle();
        expect(has('preset-undo')).toBe(false);
        el('preset-karaoke').click();
        await settle();
        expect(has('preset-undo')).toBe(true);
        input('vocal', '40');
        await vi.waitFor(() => expect(has('preset-undo')).toBe(false)); // the exit animation unmounts a frame later, slower on CI
      });
    });

    describe('tips', () => {
      const tip = () => document.querySelector('[role=tooltip]');
      it('shows what a preset does on keyboard focus and hides it on blur', async () => {
        await load({ stored: { mode: 'separate' } });
        expect(tip()).toBeNull();
        el('preset-karaoke').dispatchEvent(new Event('focusin', { bubbles: true }));
        await settle();
        expect(tip()!.textContent).toBe('Vocal 0%, instrumental 100%');
        el('preset-karaoke').dispatchEvent(new Event('focusout', { bubbles: true }));
        await settle();
        expect(tip()).toBeNull();
      });

      it('shows after a short hover and goes away on a press', async () => {
        await load({ stored: { mode: 'separate' } });
        el('preset-acappella').dispatchEvent(new Event('pointerover', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 650));
        expect(tip()!.textContent).toBe('Vocal 100%, instrumental 0%');
        el('preset-acappella').dispatchEvent(new Event('pointerdown', { bubbles: true }));
        await settle();
        expect(tip()).toBeNull();
      });
    });

    it('moving a slider clears the preset highlight', async () => {
      await load({ stored: { mode: 'separate' } });
      expect(pressed()).toEqual(['preset-reset']);
      await drag('vocal', '55');
      expect(pressed()).toEqual([]);
    });

    it('loading shows the warming banner', async () => {
      await load({ stored: { mode: 'separate' }, status: sep('loading') });
      expect(kind()).toBe('warming');
      expect(banner()!.textContent).toMatch(/Warming up/);
    });

    it('polls while loading and shows the delay once ML is on', async () => {
      await load({ stored: { mode: 'separate' }, status: sep('loading') });
      expect(kind()).toBe('warming');
      (chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(live(120.2));
      await new Promise((r) => setTimeout(r, 600));
      expect(kind()).toBe('live');
      expect(banner()!.textContent).toMatch(/0\.1 s audio delay/);
    });

    it('warming up: says the original mix plays, and keeps polling', async () => {
      await load({ stored: { mode: 'separate' }, status: sep('on', { choice: { state: 'warming' } }, 'bypass', 0) });
      expect(banner()!.textContent).toMatch(/original mix keeps playing/);
      (chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(live(120.2));
      await new Promise((r) => setTimeout(r, 600));
      expect(kind()).toBe('live');
    });

    it('keeps polling while live, so a later stop shows without reopening the popup', async () => {
      await load({ stored: { mode: 'separate' }, status: live(120.2) });
      expect(kind()).toBe('live');
      (chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValue(sep('on', { choice: { state: 'stopped', cause: 'ML missed its deadline' } }, 'bypass', 0));
      await vi.waitFor(() => expect(kind()).toBe('stopped'), { timeout: 3500 });
    }, 5000);

    it('leaving the Separate tab clears the separation banner', async () => {
      await load({ stored: { mode: 'separate' }, status: live(305) });
      expect(banner()!.textContent).toMatch(/0\.3 s audio delay/);
      tabDefault();
      await settle(); // the status read afterwards still says live: the banner follows the tab
      expect(banner()).toBeNull();
    });

    it('on shows the delay in seconds with one decimal', async () => {
      await load({ stored: { mode: 'separate' }, status: live(303.4) });
      expect(banner()!.textContent).toMatch(/Separating live.*0\.3 s audio delay/);
    });

    // A finished download (first, update, supported models) makes the tab probe again while the popup stays open.
    it.each(['unavailable', 'stopped'] as const)('%s: keeps polling, so a probe that starts later shows', async (state) => {
      const o: Opts = { stored: { mode: 'separate', mlModel: 'duality' }, status: sep('on', { choice: { state, cause: 'the High quality model is not downloaded' } }, 'bypass', 0) };
      await load(o);
      expect(kind()).toBe(state);
      o.status = sep('on', { choice: { state: 'on' } }, 'ml', 2000);
      await vi.waitFor(() => expect(kind()).toBe('live'), { timeout: 4000 });
    });

    it('unavailable shows the cause and that the original plays, with no retry buttons', async () => {
      await load({ stored: { mode: 'separate' }, status: sep('on', { choice: { state: 'unavailable', cause: 'no webgpu' } }, 'bypass', 0) });
      expect(kind()).toBe('unavailable');
      expect(banner()!.textContent).toMatch(/Separation unavailable.*no webgpu\. The original mix is playing\./);
      expect(has('act-retry')).toBe(false);
    });

    describe('model not downloaded', () => {
      const missing = (cause: string) => sep('on', { choice: { state: 'unavailable', cause } }, 'bypass', 0);
      const notDownloaded = (label: string) => missing(`the ${label} model is not downloaded`);
      // `at` is read when the record is used: a download older than STALL_MS counts as stopped, and on a slow run that much time passes before these tests start.
      const progress = () => ({ phase: 'downloading', version: 1, done: 1, total: 2, at: Date.now() });
      const installs = () => sendMessage.mock.calls.map((c) => c[0]).filter((m: { type: string }) => m.type === 'model-install');
      /** The elements scrolled into view. */
      let scrolled: Element[];
      beforeEach(() => {
        scrolled = [];
        vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) { scrolled.push(this); });
      });
      afterEach(() => vi.restoreAllMocks());
      const click = async () => {
        el('act-download-model').click();
        await settle();
      };
      /** What the background writes once the download runs. */
      const storageSays = async (changes: Record<string, unknown>) => {
        const onChanged = vi.mocked(chrome.storage.onChanged.addListener).mock.calls;
        await act(async () => onChanged.forEach(([fn]) => fn(Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, { newValue: v }])), 'local')));
      };
      const barIn = (row: string) => el(row).querySelector('[role=progressbar]');

      it('has no button for another cause', async () => {
        for (const cause of ['no webgpu', 'Best Vocal is not supported on this GPU (no fp16)', 'the High quality model is out of date: download it again']) {
          await load({ stored: { mode: 'separate', mlModel: 'duality' }, status: missing(cause) });
          expect(banner()).not.toBeNull();
          expect(has('act-download-model')).toBe(false);
          await unmountRoots();
        }
      });

      it('the banner button shows the size once it is known', async () => {
        await load({ stored: { mode: 'separate', mlModel: 'duality' }, status: notDownloaded('High quality'), local: { 'modelRemote.duality-mem': { format: MODEL_FORMAT, version: 1, files: { 'duality-mem.onnx': 100 * 2 ** 20 }, checkedAt: 0 } } });
        expect(el('act-download-model').textContent).toBe('Download (100 MB)');
      });

      it('downloads the model, opens Advanced and scrolls to the progress bar once it appears', async () => {
        await load({ stored: { mode: 'separate', mlModel: 'duality' }, status: notDownloaded('High quality') });
        el('advanced-toggle').click(); // a chosen model opens Advanced by itself: close it first
        await settle();
        expect(banner()!.contains(el('act-download-model'))).toBe(true);
        expect(el('act-download-model').textContent).toBe('Download');
        await click();
        expect(installs()).toEqual([{ type: 'model-install', id: 'duality' }]);
        expect(isOpen('advanced')).toBe(true);
        expect(scrolled).toEqual([]);
        await storageSays({ 'modelProgress.duality-mem': progress() });
        await vi.waitFor(() => expect(scrolled).toEqual([barIn('model-row')]));
        expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
      });

      it('scrolls instantly with reduced motion', async () => {
        vi.spyOn(window, 'matchMedia').mockImplementation((q) => ({ matches: q.includes('reduced-motion'), media: q, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) as unknown as MediaQueryList);
        await load({ stored: { mode: 'separate', mlModel: 'duality' }, status: notDownloaded('High quality'), local: { 'modelProgress.duality-mem': progress() } });
        await click();
        await vi.waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ behavior: 'instant', block: 'center' }));
      });

      it('acts on the model in the cause, not the selected one', async () => {
        await load({ stored: { mode: 'separate', mlModel: 'deux' }, status: notDownloaded('Best Instrumental') });
        expect(el('wanted-row').dataset.model).toBe('sw');
        await click();
        expect(installs()).toEqual([{ type: 'model-install', id: 'sw' }]);
        await storageSays({ 'modelProgress.sw-mem': progress() });
        expect(el('wanted-text').textContent).toMatch(/^Best Instrumental: Downloading… 50%/);
      });

      it.each([['Drum split', 'drums', 'splitInstrumental'], ['Guitar split', 'guitar', 'splitGuitar']])('%s: opens Split instrumental too', async (label, id, setting) => {
        await load({ stored: { mode: 'separate', [setting]: true }, status: notDownloaded(label) });
        el('split-toggle').click();
        el('advanced-toggle').click();
        await settle();
        expect(isOpen('split')).toBe(false);
        await click();
        expect(installs()).toEqual([{ type: 'model-install', id }]);
        expect(isOpen('advanced') && isOpen('split')).toBe(true);
        await storageSays({ [`modelProgress.${id}`]: progress() });
        await vi.waitFor(() => expect(scrolled).toEqual([barIn(`${id}-row`)]));
      });

      it('while the download runs, only scrolls', async () => {
        await load({ stored: { mode: 'separate', mlModel: 'duality' }, status: notDownloaded('High quality'), local: { 'modelProgress.duality-mem': progress() } });
        expect(el('act-download-model').textContent).toBe('Show progress');
        await click();
        await vi.waitFor(() => expect(scrolled).toEqual([barIn('model-row')]));
        expect(installs()).toEqual([]);
      });

      it('after a failed download tries again, and scrolls to the row if no bar ever appears', async () => {
        const failed = { phase: 'error', version: 1, done: 0, total: 2, at: Date.now(), error: 'offline' };
        await load({ stored: { mode: 'separate', mlModel: 'duality' }, status: notDownloaded('High quality'), local: { 'modelProgress.duality-mem': failed } });
        expect(el('act-download-model').textContent).toBe('Try again');
        const stop = vi.spyOn(window, 'clearInterval');
        await click();
        expect(installs()).toEqual([{ type: 'model-install', id: 'duality' }]);
        await vi.waitFor(() => expect(scrolled).toEqual([el('model-row')]), { timeout: 3000 });
        expect(stop).toHaveBeenCalled();
      });

      it('on a GPU without fp16 downloads the supported models', async () => {
        vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { gpu: { requestAdapter: async () => ({ features: new Set() }) } }));
        await load({ stored: { mode: 'separate' }, status: missing('this GPU has no fp16 support: download the Default model for this GPU') });
        await click();
        expect(installs()).toEqual([{ type: 'model-install', id: 'compat' }]);
        expect(isOpen('advanced')).toBe(true);
        await storageSays({ 'modelProgress.compat': progress() });
        await vi.waitFor(() => expect(scrolled).toEqual([barIn('model-row')]));
      });

      it('keeps the button in compact view', async () => {
        localStorage.setItem('compact', '1');
        await load({ stored: { mode: 'separate', mlModel: 'duality' }, status: notDownloaded('High quality') });
        expect(el('compact-toggle').getAttribute('aria-pressed')).toBe('true');
        expect(has('act-download-model')).toBe(true);
      });

      it('the Preload banner has the same button', async () => {
        const error = 'Separation is not available: the High quality model is not downloaded';
        await load({ stored: { mode: 'separate', preload: true, mlModel: 'duality' }, status: { ...okStatus, preload: { state: 'error', progress: { state: 'error', stage: 'preparing', chunk: 0, chunks: 0, percent: 0, detail: 'Preloading stopped.', error } } } });
        expect(el('preload-banner').contains(el('act-download-model'))).toBe(true);
        await click();
        expect(installs()).toEqual([{ type: 'model-install', id: 'duality' }]);
      });
    });

    describe('stopped (device too slow)', () => {
      const stopped = sep('on', { choice: { state: 'stopped', cause: 'ML missed its deadline' } }, 'bypass', 0);

      it('says the device is too slow and the original plays', async () => {
        await load({ stored: { mode: 'separate' }, status: stopped });
        expect(kind()).toBe('stopped');
        expect(banner()!.textContent).toMatch(/too slow to separate in real time \(ML missed its deadline\)\. The original mix is playing\./);
      });

      it('on the Default model offers a longer delay limit and a retry, not a model switch', async () => {
        await load({ stored: { mode: 'separate', mlDelayS: 2 }, status: stopped });
        expect(has('act-default-model')).toBe(false);
        expect(el('act-raise-delay').textContent).toBe('Raise delay limit to 4 s');
        el('act-raise-delay').click();
        await settle();
        expect(sent().at(-1).settings.mlDelayS).toBe(4);
      });

      it('on another model offers to switch to the Fast (Default) model', async () => {
        await load({ stored: { mode: 'separate', mlModel: 'deux', mlDelayS: 15 }, status: stopped });
        expect(has('act-raise-delay')).toBe(false); // already at the longest limit
        el('act-default-model').click();
        await settle();
        expect(sent().at(-1).settings.mlModel).toBe('mdx');
      });

      it('offers the high performance GPU unless it is already chosen', async () => {
        await load({ stored: { mode: 'separate' }, status: stopped });
        el('act-fast-gpu').click();
        await settle();
        expect(sent().at(-1).settings.gpu).toBe('high-performance');
        await load({ stored: { mode: 'separate', gpu: 'high-performance' }, status: stopped });
        expect(has('act-fast-gpu')).toBe(false);
      });

      it('hides the high performance GPU button when the current GPU is already the fastest', async () => {
        const adapter = { info: { description: 'Only GPU' } };
        vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { gpu: { requestAdapter: async () => adapter } }));
        try {
          await load({ stored: { mode: 'separate' }, status: stopped });
          await settle();
          expect(has('act-fast-gpu')).toBe(false);
        } finally {
          await unmountRoots(); // effect cleanups still need the chrome stub
          vi.unstubAllGlobals();
        }
      });

      it('offers Switch to Preload Audio', async () => {
        await load({ stored: { mode: 'separate' }, status: stopped });
        expect(el('act-preload').textContent).toBe('Switch to Preload Audio');
        el('act-preload').click();
        await settle();
        expect(sent().at(-1).settings.preload).toBe(true);
      });

      it('Try again turns Separate off and on again', async () => {
        await load({ stored: { mode: 'separate' }, status: stopped });
        el('act-retry').click();
        await settle();
        expect(sent().map((m: { settings: { mode: string } }) => m.settings.mode)).toEqual(['default', 'separate']);
      });
    });

    it('error status', async () => {
      await load({ stored: { mode: 'separate' }, status: sep('error', { error: 'no worklet' }) });
      expect(banner()!.textContent).toMatch(/Separation unavailable.*no worklet\. The original mix is playing\./);
    });

    it('shows nothing without separation info', async () => {
      await load({ stored: { mode: 'separate' } });
      expect(banner()).toBeNull();
      expect(el('status').textContent).toBe('');
    });

    describe('Preload Audio', () => {
      const pre = (preload: object): ContentStatus => ({ ...okStatus, preload } as ContentStatus);
      const box = () => document.getElementById('preload-banner');
      const messages = () => (chrome.tabs.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1]?.type);
      const progress = { state: 'running', stage: 'recording', chunk: 2, chunks: 14, percent: 31, detail: 'Chunk 2/14 · 1:05 / 3:30 · 1 of 14 processed' };

      it('the Advanced Processing switch picks Live or Preload audio', async () => {
        await load({ stored: { mode: 'separate' } });
        el('advanced-toggle').click();
        await settle();
        expect(el('processing-live').getAttribute('aria-pressed')).toBe('true');
        el('processing-preload').click();
        await settle();
        expect(sent().at(-1).settings.preload).toBe(true);
        expect(el('processing-preload').getAttribute('aria-pressed')).toBe('true');
        el('processing-live').click();
        await settle();
        expect(sent().at(-1).settings.preload).toBe(false);
      });

      describe('Session memory', () => {
        const open = async (mlModel: string, extra: Record<string, unknown> = {}) => {
          await load({ stored: { mode: 'separate', mlModel, ...extra } });
          el('advanced-toggle').click();
          await settle();
        };
        for (const m of ['duality', 'deux', 'sw']) {
          it(`is shown for ${m}, Auto pressed with its note`, async () => {
            await open(m);
            expect(el('segmem-auto').getAttribute('aria-pressed')).toBe('true');
            expect(el('segmem-on').getAttribute('aria-pressed')).toBe('false');
            expect(el('segmem-note').textContent).toBe('On while your GPU keeps up, off when it cannot.');
            expect(document.querySelector('[role="group"][aria-label="Session memory"]')).not.toBeNull();
          });
        }
        it('is absent for mdx', async () => {
          await open('mdx');
          expect(has('segmem-row')).toBe(false);
        });
        it('shows the pressed state and note per stored mode', async () => {
          await open('duality', { segmemMode: 'on' });
          expect(el('segmem-on').getAttribute('aria-pressed')).toBe('true');
          expect(el('segmem-note').textContent).toMatch(/Stops with an error if your GPU is too slow/);
          await unmountRoots();
          await open('duality', { segmemMode: 'off' });
          expect(el('segmem-off').getAttribute('aria-pressed')).toBe('true');
          expect(el('segmem-note').textContent).toBe('Uses less GPU, lower quality.');
        });
        it('a click sends the mode', async () => {
          await open('duality');
          el('segmem-on').click();
          await settle();
          expect(sent().at(-1).settings.segmemMode).toBe('on');
          expect(el('segmem-on').getAttribute('aria-pressed')).toBe('true');
          el('segmem-off').click();
          await settle();
          expect(sent().at(-1).settings.segmemMode).toBe('off');
          el('segmem-auto').click();
          await settle();
          expect(sent().at(-1).settings.segmemMode).toBe('auto');
        });
        it('Always on too slow says raise the delay limit or set Auto once', async () => {
          const cause = 'too slow for a 3 s delay (a step takes 900 ms for 2.0 s of audio): try a longer delay limit (Session memory is Always on: raise the delay limit or set Session memory to Auto)';
          await load({ stored: { mode: 'separate', mlModel: 'duality', segmemMode: 'on' }, status: sep('on', { choice: { state: 'unavailable', cause } }, 'bypass', 0) });
          const t = banner()!.textContent!;
          expect(t).toMatch(/raise the delay limit or set Session memory to Auto\)\. The original mix is playing\./);
          expect(t.match(/raise the delay limit/g)).toHaveLength(1);
          expect(t).not.toMatch(/try a longer delay limit/);
        });
        it('Always on too slow at the maximum delay says only to set Auto', async () => {
          const cause = alwaysOnCause('too slow for a 10 s delay (a step takes 4000 ms for 2.0 s of audio)', true);
          await load({ stored: { mode: 'separate', mlModel: 'duality', segmemMode: 'on' }, status: sep('on', { choice: { state: 'unavailable', cause } }, 'bypass', 0) });
          const t = banner()!.textContent!;
          expect(t).toMatch(/\(Session memory is Always on: set Session memory to Auto\)\. The original mix is playing\./);
          expect(t).not.toMatch(/delay limit/);
          expect(t.match(/Session memory to Auto/g)).toHaveLength(1);
        });
        it('Always on too slow below the maximum delay keeps one raise-the-limit hint (worker text)', async () => {
          const cause = alwaysOnCause('too slow for a 5 s delay (a step takes 4000 ms for 2.0 s of audio): try a longer delay limit', false);
          await load({ stored: { mode: 'separate', mlModel: 'duality', segmemMode: 'on' }, status: sep('on', { choice: { state: 'unavailable', cause } }, 'bypass', 0) });
          expect(banner()!.textContent!.match(/delay limit/g)).toHaveLength(1);
        });
      });

      it('loading shows the bar, the small detail text and Cancel, which stops the preload', async () => {
        await load({ stored: { mode: 'separate', preload: true }, status: pre({ state: 'loading', progress }) });
        expect(box()!.dataset.state).toBe('loading');
        expect(el('preload-progress').getAttribute('aria-valuenow')).toBe('31');
        expect(el('preload-detail').textContent).toBe('31% · Chunk 2/14 · 1:05 / 3:30 · 1 of 14 processed');
        expect(banner()).toBeNull(); // the live banner is not shown in this mode
        el('preload-cancel').click();
        await settle();
        expect(messages()).toContain('preload-cancel');
      });

      it('nothing preloaded yet offers to preload and to go back to Live', async () => {
        await load({ stored: { mode: 'separate', preload: true }, status: pre({ state: 'idle' }) });
        expect(box()!.textContent).toMatch(/Not preloaded yet/);
        el('preload-start').click();
        await settle();
        expect(messages()).toContain('preload-start');
        el('preload-live').click();
        await settle();
        expect(sent().at(-1).settings.preload).toBe(false);
      });

      it('ready says it plays from memory; with other model settings it offers to preload again', async () => {
        await load({ stored: { mode: 'separate', preload: true }, status: pre({ state: 'ready', bytes: 170e6 }) });
        expect(box()!.textContent).toMatch(/Playing the preloaded audio.*170 MB in memory/);
        expect(has('preload-again')).toBe(false);
        await load({ stored: { mode: 'separate', preload: true }, status: pre({ state: 'ready', bytes: 170e6, stale: true }) });
        expect(box()!.textContent).not.toMatch(/Playing the preloaded audio/);
        expect(box()!.textContent).toMatch(/Preloaded with other settings/);
        expect(el('preload-text').textContent).toMatch(/another model or split/);
        expect(has('preload-again')).toBe(true);
      });

      it('ready: says when the original audio plays instead, and that pitch is not applied', async () => {
        await load({ stored: { mode: 'separate', preload: true }, status: pre({ state: 'ready', bytes: 1e6, holding: 'another clip (an ad?) is playing' }) });
        expect(el('preload-text').textContent).toBe('The original audio plays now: another clip (an ad?) is playing.');
        await load({ stored: { mode: 'separate', preload: true, pitch: 2 }, status: pre({ state: 'ready', bytes: 1e6 }) });
        expect(el('preload-text').textContent).toMatch(/Pitch shift does not apply/);
      });

      it('an error shows the reason, Try again and Use Live mode', async () => {
        await load({ stored: { mode: 'separate', preload: true }, status: pre({ state: 'error', progress: { ...progress, state: 'error', error: 'The model did not start in time' } }) });
        expect(el('preload-text').textContent).toBe('The model did not start in time. The original audio plays.');
        expect(has('preload-retry') && has('preload-live')).toBe(true);
      });

      it('a video too long for the memory offers Export instead of Try again, and opens the Export section', async () => {
        await load({ stored: { mode: 'separate', preload: true }, status: pre({ state: 'error', tooBig: true, progress: { ...progress, state: 'error', error: 'This video is too long to keep in memory' } }) });
        expect(has('preload-retry')).toBe(false);
        el('export-toggle').click();
        await settle();
        expect(isOpen('export')).toBe(false);
        el('preload-export').click();
        await settle();
        expect(isOpen('export')).toBe(true);
      });

      it('opens the Export section in Preload mode', async () => {
        await load({ stored: { mode: 'separate', preload: true }, status: pre({ state: 'idle' }) });
        expect(isOpen('export')).toBe(true);
        expect(has('export-start')).toBe(true);
      });

      it('the Default tab has no Preload banner', async () => {
        await load({ stored: { mode: 'default', preload: true }, status: pre({ state: 'idle' }) });
        expect(box()).toBeNull();
      });
    });
  });
});

describe('popup High quality notice', () => {
  const notice = () => document.getElementById('hq-notice');
  const local = { hqNotice: true };

  it.each([
    ['mdx', 'You are on Fast (Default) for now. Choose High quality again to download it (about 440 MB).'],
    ['deux', 'Choose High quality again to download it (about 440 MB).'],
    ['duality', 'Download it under Advanced to use it (about 440 MB).'],
  ])('with %s selected says only what is true', async (mlModel, text) => {
    await load({ stored: { mlModel }, local });
    expect(notice()!.querySelector('h2')!.textContent).toBe('High quality has a new model');
    expect(notice()!.querySelector('p')!.textContent).toBe(text);
  });

  it('goes away on Dismiss and stores that', async () => {
    await load({ local });
    el('hq-notice-dismiss').click();
    await settle();
    expect(notice()).toBeNull();
    expect(chrome.storage.local.set).toHaveBeenCalledWith({ hqNotice: false });
  });

  it('goes away when the flag is cleared while the popup is open', async () => {
    await load({ local });
    const listeners = vi.mocked(chrome.storage.onChanged.addListener).mock.calls.map((c) => c[0]);
    await act(async () => listeners.forEach((l) => l({ hqNotice: { newValue: false } }, 'local')));
    expect(notice()).toBeNull();
  });

  it.each([['fresh install', {}], ['dismissed or downloaded', { hqNotice: false }]])('is not shown: %s', async (_name, stored) => {
    await load({ local: stored });
    expect(notice()).toBeNull();
  });
});

describe('popup without a usable GPU (CPU)', () => {
  const MISSING = 'no usable GPU: download the Default model to run it on the CPU';
  const remote = { format: MODEL_FORMAT, version: 3, files: { 'x.onnx': 66 * 2 ** 20 }, checkedAt: Date.now() };
  const offered = { 'modelRemote.compat': remote };
  const installed = { ...offered, 'modelInstalled.compat': remote };
  const sep = (state: string, choice: object, processingMs = 4000): ContentStatus => ({ ...okStatus, separation: { state, latency: { engine: 'ml', processingMs }, choice } }) as ContentStatus;
  const stored = { mode: 'separate', mlModel: 'duality', splitInstrumental: true, splitGuitar: true, mlDelayS: 8 };
  const cpuLoad = async (o: Opts = {}) => {
    stubAdapter(null);
    localStorage.setItem('advancedOpen', '1');
    await load({ stored, local: installed, ...o });
  };
  const text = () => document.body.textContent!;
  const title = () => banner()!.querySelector('h2')!.textContent;
  const body = () => banner()!.querySelector('p')!.textContent;
  const buttons = () => [...document.querySelectorAll('[id^=act-]')].map((b) => b.textContent);
  /** Nothing on the CPU talks about a GPU, apart from the three texts that say there is none or that one is needed. */
  const noGpuAdvice = () => expect(text().replace(/No usable GPU found|Chrome found no GPU it can use\.|need a GPU\.|no usable GPU: download/g, '')).not.toMatch(/GPU|fp16/);

  it('A1 offers the download with its size', async () => {
    await cpuLoad({ local: offered, status: sep('on', { state: 'unavailable', cause: MISSING }) });
    expect(title()).toBe('Separate on your CPU');
    expect(body()).toBe('Chrome found no GPU it can use. Your CPU can run the Fast (Default) model after a one-time download.');
    expect(el('act-download-model').textContent).toBe('Download (66 MB)');
    expect(banner()!.className).toContain('bg-brand-tint');
    expect(el('model-text').textContent).toBe('Fast (Default) for your CPU is a one-time download.');
    noGpuAdvice();
    el('act-download-model').click();
    expect(sendMessage).toHaveBeenCalledWith({ type: 'model-install', id: 'compat' });
    expect(sent()).toEqual([]);
  });

  it('keeps the error view when the download failed', async () => {
    const failed = { ...offered, 'modelProgress.compat': { phase: 'error', version: 3, done: 0, total: 1, at: Date.now(), error: 'the connection was lost' } };
    await cpuLoad({ local: failed, status: sep('on', { state: 'unavailable', cause: MISSING }) });
    expect(title()).toBe('Separation unavailable');
    expect(el('act-download-model').textContent).toBe('Try again');
    expect(has('act-preload')).toBe(false);
    noGpuAdvice();
  });

  it('A2 tests the CPU speed', async () => {
    await cpuLoad({ status: sep('loading', { state: 'warming' }) });
    expect(title()).toBe('Warming up');
    expect(body()).toBe('Testing your CPU speed. The original mix keeps playing until it is ready.');
    noGpuAdvice();
  });

  it('A3 says it separates live on the CPU', async () => {
    await cpuLoad({ status: sep('on', { state: 'live', device: 'cpu' }, 3000) });
    expect(title()).toBe('Separating live on your CPU');
    expect(body()).toBe('3.0 s audio delay.');
    noGpuAdvice();
  });

  it.each(['unavailable', 'stopped'])('A4 too slow (%s): Preload or try again, no GPU advice', async (state) => {
    await cpuLoad({ status: sep('on', { state, device: 'cpu', tooSlow: true, cause: 'too slow on this CPU for live' }) });
    expect(title()).toBe('Your CPU is too slow for live');
    expect(body()).toBe('Preload Audio still works: it separates the whole video first. The original mix is playing.');
    expect(buttons()).toEqual(['Switch to Preload Audio', 'Try again']);
    noGpuAdvice();
    el('act-preload').click();
    await settle();
    expect(sent().at(-1).settings).toMatchObject({ preload: true, mlModel: 'duality', splitInstrumental: true, splitGuitar: true, mlDelayS: 8 });
  });

  it('A5 preloads on the CPU', async () => {
    const status = { ...okStatus, preload: { state: 'loading', progress: { state: 'running', stage: 'recording', percent: 34, detail: '' } } } as unknown as ContentStatus;
    await cpuLoad({ stored: { ...stored, preload: true }, status });
    expect(el('preload-banner').querySelector('h2')!.textContent).toBe('Preloading audio on your CPU');
    expect(el('preload-text').textContent).toBe('Separating the whole video first. This can take longer than the video itself. Keep this tab open.');
    expect(has('preload-progress')).toBe(true);
    expect(el('preload-cancel').textContent).toBe('Cancel');
  });

  it('A6 has no choice of model, GPU or splits, and keeps the stored ones', async () => {
    await cpuLoad({ status: sep('on', { state: 'live', device: 'cpu' }, 2500) });
    expect(el('ml-model').textContent).toBe('Fast (Default)The only model that runs on the CPU');
    expect(el('ml-runs-on').textContent).toBe('CPUNo usable GPU found');
    expect(el('split-gpu').textContent).toBe('Drum and guitar split need a GPU.');
    for (const id of ['ml-gpu', 'split-on', 'split-guitar', 'split-toggle', 'split-focus-model', 'segmem-row', 'drums', 'guitar', 'drums-row', 'guitar-row']) expect(has(id), id).toBe(false);
    expect(el('ml-delay-hint').textContent).toBe('Now using 2.50 s. More audio delay gives more quality but uses more CPU.');
    expect(el('model-text').textContent).toBe('Fast (Default) model v3 installed.');
    expect(has('model-uninstall')).toBe(true);
    el('export-toggle').click();
    el('export-audio-toggle').click();
    await settle();
    expect(el('export-model').textContent).toBe('Fast (Default)The only model that runs on the CPU');
    expect(has('export-split-drums')).toBe(false);
    expect(el('export-split-gpu').textContent).toBe('Drum and guitar split need a GPU.');
    noGpuAdvice();
    expect(sent()).toEqual([]);
  });

  it('the delay shows the CPU range and stores a value only when the user applies one', async () => {
    await cpuLoad();
    const slider = el<HTMLInputElement>('ml-delay');
    expect([slider.min, slider.max, slider.value]).toEqual(['3', '4', '4']); // stored 8
    expect(el<HTMLButtonElement>('ml-delay-apply').disabled).toBe(true);
    input('ml-delay', '3');
    await settle();
    input('ml-delay', '4');
    await settle();
    expect(el<HTMLButtonElement>('ml-delay-apply').disabled).toBe(true);
    expect(sent()).toEqual([]);
    input('ml-delay', '3');
    await settle();
    el('ml-delay-apply').click();
    await settle();
    expect(sent().at(-1).settings).toMatchObject({ mlDelayS: 3, mlModel: 'duality' });
  });

  it('shows 3 s for the stored GPU default of 2 s', async () => {
    await cpuLoad({ stored: { mode: 'separate' } });
    expect(el<HTMLInputElement>('ml-delay').value).toBe('3');
    expect(el<HTMLButtonElement>('ml-delay-apply').disabled).toBe(true);
  });

  it('a GPU keeps its menus, switches and texts', async () => {
    localStorage.setItem('advancedOpen', '1');
    await load({ stored: { ...stored, mlModel: 'mdx' }, local: installed, status: sep('on', { state: 'warming' }) });
    expect(body()).toBe('Testing your GPU speed. The original mix keeps playing until it is ready.');
    for (const id of ['ml-gpu', 'split-on', 'split-guitar', 'drums', 'guitar']) expect(has(id), id).toBe(true);
    for (const id of ['ml-runs-on', 'split-gpu']) expect(has(id), id).toBe(false);
    expect(el('ml-delay-hint').textContent).toContain('uses more GPU.');
    expect(text()).not.toContain('CPU');
  });
});
