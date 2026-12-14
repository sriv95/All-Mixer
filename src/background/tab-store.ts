import { DEFAULT_SETTINGS, normalizeSettings, type MixerSettings } from '../shared/settings';

/** Minimal slice of chrome.storage.StorageArea we use (easy to fake in tests). */
export interface KeyValueArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

export const tabKey = (tabId: number) => `tab:${tabId}`;
export const tabHostKey = (tabId: number) => `tabhost:${tabId}`;
export const siteKey = (host: string) => `site:${host}`;

/** Hostname of a page URL, or null for a URL without one (not a web page). */
export function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/** The Separate-mode settings kept per site. Everything else (volume, pitch, reverb, EQ) is Default-mode and stays per tab. */
export const SEPARATE_KEYS = [
  'vocalPct', 'instrumentalPct', 'mlModel', 'splitInstrumental', 'splitGuitar', 'drumsPct', 'guitarPct',
  'bassPct', 'pianoPct', 'othersPct', 'mlDelayS', 'gpu', 'pitchSplit', 'vocalPitch', 'instrPitch', 'preload', 'segmemMode',
] as const satisfies readonly (keyof MixerSettings)[];

function pickSeparate(s: MixerSettings): Partial<MixerSettings> {
  return Object.fromEntries(SEPARATE_KEYS.map((k) => [k, s[k]]));
}

/**
 * Per-tab settings. Backed by chrome.storage.session: survives SPA navigation,
 * reloads and service-worker restarts, and is cleared when the browser closes.
 */
export class TabStore {
  /** `sites` holds the per-hostname Separate settings: chrome.storage.local, so they survive restarts. */
  constructor(
    private readonly area: KeyValueArea,
    private readonly sites: KeyValueArea = area,
  ) {}

  async get(tabId: number): Promise<MixerSettings> {
    const key = tabKey(tabId);
    const items = await this.area.get(key);
    return key in items ? normalizeSettings(items[key]) : { ...DEFAULT_SETTINGS };
  }

  /**
   * Store a tab's settings. Turning Separate on loads the site's saved Separate settings (or the defaults);
   * while Separate is on, its settings are saved for the site. Without a host nothing is per site.
   */
  async set(tabId: number, settings: unknown, host: string | null = null): Promise<MixerSettings> {
    let clean = normalizeSettings(settings);
    if (host && clean.mode === 'separate') {
      const key = siteKey(host);
      if ((await this.get(tabId)).mode !== 'separate') {
        const saved = (await this.sites.get(key))[key];
        clean = normalizeSettings({ ...clean, ...pickSeparate(DEFAULT_SETTINGS as MixerSettings), ...(saved && typeof saved === 'object' ? saved : {}) });
      } else {
        await this.sites.set({ [key]: pickSeparate(clean) });
      }
    }
    await this.area.set({ [tabKey(tabId)]: clean });
    return clean;
  }

  /**
   * A tab that loads a site (new tab, or its hostname changed) starts in Default, even when the site has saved
   * Separate settings. A reload or same-host navigation keeps the mode. Returns the settings and whether they were reset.
   */
  async sync(tabId: number, host: string | null): Promise<{ settings: MixerSettings; reset: boolean }> {
    const settings = await this.get(tabId);
    if (!host) return { settings, reset: false };
    const hk = tabHostKey(tabId);
    if ((await this.area.get(hk))[hk] === host) return { settings, reset: false };
    const next = { ...settings, mode: 'default' as const };
    await this.area.set({ [tabKey(tabId)]: next, [hk]: host });
    return { settings: next, reset: settings.mode !== 'default' };
  }

  async remove(tabId: number): Promise<void> {
    await this.area.remove(tabKey(tabId));
    await this.area.remove(tabHostKey(tabId));
  }
}
