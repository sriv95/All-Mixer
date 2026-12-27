import type { ApplySettings, BackgroundRequest } from '../shared/messages';
import { TabStore, hostOf } from './tab-store';
import { LyricsCache } from './lyrics-cache';
import { findLrcmuxLyrics } from '../lyrics/lrcmux';
import { findLyrics, searchLyrics } from '../lyrics/lrclib';
import { ModelManager } from './model-manager';
import { endHqNotice, migrateModels } from './migrate';
import { opfsFiles } from '../shared/model-files';
import { Badges } from './badge';
import type { FoundLyrics } from '../lyrics/lrclib-types';
import type { ModelId } from '../shared/model-store';

const store = new TabStore(chrome.storage.session, chrome.storage.local);
const lyricsCache = new LyricsCache(chrome.storage.local);
const lrcmuxCache = new LyricsCache<FoundLyrics>(chrome.storage.local, Date.now, 'lrcmux-lyrics:');
const models = new ModelManager(chrome.storage.local);
const badges = new Badges();

// A stopped service worker would end the download: any extension API call resets its idle timer.
function install(id: ModelId): Promise<void> {
  const t = setInterval(() => void chrome.runtime.getPlatformInfo(), 20_000);
  return models.install(id).finally(() => clearInterval(t));
}

// Removed models (RoFormer, Kim Vocal 2, kara2): clean up their files and records (migrate.ts). Idempotent.
const migrate = () => void migrateModels(chrome.storage.local, opfsFiles(), chrome.storage.session.get(null)).catch((e) => console.error('[All Mixer!] model migration', e));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some((k) => k.startsWith('modelInstalled.'))) void endHqNotice(chrome.storage.local);
});
chrome.runtime.onInstalled.addListener(migrate);
chrome.runtime.onStartup.addListener(migrate);

const hostOfTab = (tabId: number) => chrome.tabs.get(tabId).then((t) => hostOf(t.url), () => null);

async function handle(msg: BackgroundRequest, sender: chrome.runtime.MessageSender): Promise<unknown> {
  switch (msg.type) {
    case 'get-my-tab-settings': {
      const tabId = sender.tab?.id;
      return tabId === undefined ? null : (await store.sync(tabId, hostOf(sender.tab?.url))).settings;
    }
    case 'get-tab-settings':
      return (await store.sync(msg.tabId, await hostOfTab(msg.tabId))).settings;
    case 'set-tab-settings': {
      const settings = await store.set(msg.tabId, msg.settings, await hostOfTab(msg.tabId));
      const apply: ApplySettings = { type: 'apply-settings', settings };
      // The content script may not be there (non-YouTube tab, or tab opened before install).
      await chrome.tabs.sendMessage(msg.tabId, apply).catch(() => {});
      return settings;
    }
    case 'fetch-lyrics':
      return lyricsCache.getOrFetch(msg.track, (t) => findLyrics(t));
    case 'fetch-lrcmux-lyrics':
      return lrcmuxCache.getOrFetch(msg.track, (t) => findLrcmuxLyrics(t));
    case 'search-lyrics':
      return searchLyrics(msg.q);
    case 'pin-lyrics':
      return lyricsCache.pin(msg.videoId, msg.found);
    case 'unpin-lyrics':
      return lyricsCache.unpin(msg.videoId);
    case 'set-badge': {
      const tabId = sender.tab?.id;
      if (tabId !== undefined) await badges.set(tabId, msg.view);
      return null;
    }
    case 'model-check':
      return models.check();
    case 'model-install':
      void install(msg.id);
      return null;
    case 'model-uninstall':
      await models.uninstall(msg.id);
      return null;
  }
}

chrome.runtime.onMessage.addListener((msg: BackgroundRequest, sender, sendResponse) => {
  handle(msg, sender).then(sendResponse, (e) => {
    // LRCLIB being down is not a bug here: warn, so it stays out of the extension's Errors list.
    const lyrics = msg.type === 'fetch-lyrics' || msg.type === 'fetch-lrcmux-lyrics' || msg.type === 'search-lyrics';
    (lyrics ? console.warn : console.error)('[All Mixer!]', e);
    sendResponse(null);
  });
  return true; // async response
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void store.remove(tabId);
  badges.clear(tabId);
});

// A full page load drops the tab's badge: stop the warming dots with it.
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'loading') badges.clear(tabId);
  // A tab that loads another site starts in Default (the same host, a reload or SPA navigation, keeps its mode).
  if (change.url !== undefined) {
    void store.sync(tabId, hostOf(change.url)).then(({ settings, reset }) => {
      if (reset) void chrome.tabs.sendMessage(tabId, { type: 'apply-settings', settings } satisfies ApplySettings).catch(() => {});
    });
  }
});
