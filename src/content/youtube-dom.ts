/**
 * All YouTube / YouTube Music DOM knowledge lives here (risk R3).
 * If YouTube changes its markup, this is the only file that should need edits.
 * Every selector and event name is covered by youtube-dom.test.ts.
 */

export type Site = 'youtube' | 'ytmusic';
/** Any other site gets volume boost / Separate mode only: no lyrics. */
export type PageSite = Site | 'generic';

const SELECTORS = {
  youtube: {
    /** Main watch / miniplayer / theater / fullscreen player all reuse this element. */
    mainVideo: ['#movie_player video.html5-main-video', 'video.html5-main-video'],
  },
  ytmusic: {
    mainVideo: ['ytmusic-player #movie_player video', '#movie_player video', 'video.html5-main-video'],
  },
} as const satisfies Record<Site, { mainVideo: readonly string[] }>;

/** Generic pages: what is playing wins, then the biggest picture (previews and ad slots are smaller), then a video over an <audio>. */
function findBestMedia(root: ParentNode): HTMLMediaElement | null {
  let best: HTMLMediaElement | null = null;
  let bestScore = -1;
  for (const el of root.querySelectorAll<HTMLMediaElement>('video, audio')) {
    const r = el.getBoundingClientRect();
    const score = (el.paused ? 0 : 1e9) + (el instanceof HTMLVideoElement ? r.width * r.height + 1 : 0);
    if (score > bestScore) {
      best = el;
      bestScore = score;
    }
  }
  return best;
}

/** Custom events YouTube's SPA router fires on `document` after navigation. */
export const NAVIGATION_EVENTS = ['yt-navigate-finish', 'yt-page-data-updated'] as const;

export function detectSite(hostname: string): Site | null {
  if (hostname === 'music.youtube.com') return 'ytmusic';
  if (hostname === 'www.youtube.com' || hostname === 'youtube.com' || hostname === 'm.youtube.com') {
    return 'youtube';
  }
  return null;
}

export function findMainVideo(site: PageSite, root: ParentNode = document): HTMLMediaElement | null {
  if (site === 'generic') return findBestMedia(root);
  for (const selector of SELECTORS[site].mainVideo) {
    const el = root.querySelector(selector);
    if (el instanceof HTMLVideoElement) return el;
  }
  return null;
}

/** Video id from a youtube.com / music.youtube.com URL (watch, shorts, live, embed). */
export function getVideoId(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const v = url.searchParams.get('v');
  if (v) return v;
  const m = url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{6,})/);
  return m ? m[1] : null;
}

/** Call `cb` after every SPA navigation. Returns an unsubscribe function. */
export function onNavigate(cb: () => void, target: Document = document): () => void {
  const win = target.defaultView;
  for (const name of NAVIGATION_EVENTS) target.addEventListener(name, cb);
  win?.addEventListener('popstate', cb);
  return () => {
    for (const name of NAVIGATION_EVENTS) target.removeEventListener(name, cb);
    win?.removeEventListener('popstate', cb);
  };
}

const MEDIA = 'video, audio';

/**
 * Call `cb` with the main <video> whenever it first appears or is replaced.
 * YouTube normally keeps one element across SPA navigation, theater mode and
 * fullscreen, but we re-check on DOM mutations and navigation to be safe.
 */
export function watchMainVideo(
  site: PageSite,
  cb: (media: HTMLMediaElement) => void,
  doc: Document = document,
): () => void {
  let current: HTMLMediaElement | null = null;
  let scheduled = false;

  const check = () => {
    scheduled = false;
    const found = findMainVideo(site, doc);
    if (found && found !== current) {
      current = found;
      cb(found);
    }
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(check);
  };

  // Most mutations on a busy page add no media: skip the document scan (and, on generic pages, the layout reads) for them.
  const addsMedia = (n: Node) => n instanceof Element && (n.matches(MEDIA) || n.querySelector(MEDIA) !== null);
  const observer = new MutationObserver((records) => {
    if (records.some((r) => Array.from(r.addedNodes).some(addsMedia))) schedule();
  });
  observer.observe(doc.documentElement, { childList: true, subtree: true });
  const offNav = onNavigate(schedule, doc);
  // Media events do not bubble but can be captured: a player that starts is a new candidate.
  if (site === 'generic') doc.addEventListener('playing', schedule, true);
  check();

  return () => {
    observer.disconnect();
    offNav();
    doc.removeEventListener('playing', schedule, true);
  };
}

/** Player time readout and seek bar, which the overlay shifts to the presented time. */
const TIME_SELECTORS = {
  youtube: {
    text: '#movie_player .ytp-time-current',
    /** One per chapter when the video has chapters. */
    fills: '#movie_player .ytp-play-progress',
    knob: '#movie_player .ytp-scrubber-container',
    bar: '#movie_player .ytp-progress-bar',
    /** The user drags the seek bar: the bar shows the dragged position, not the playing one. */
    dragging: '#movie_player.seeking-mode',
  },
  ytmusic: {
    text: 'ytmusic-player-bar .time-info',
    fills: 'ytmusic-player-bar #primaryProgress',
    knob: 'ytmusic-player-bar #sliderKnob',
    bar: 'ytmusic-player-bar #progress-bar',
    dragging: null,
  },
} as const satisfies Record<Site, Record<string, string | null>>;

export interface TimeElements {
  text: HTMLElement | null;
  fills: HTMLElement[];
  knob: HTMLElement | null;
  bar: HTMLElement | null;
  dragging: boolean;
}

export function findTimeElements(site: Site, doc: ParentNode = document): TimeElements {
  const s = TIME_SELECTORS[site];
  return {
    text: doc.querySelector<HTMLElement>(s.text),
    fills: [...doc.querySelectorAll<HTMLElement>(s.fills)],
    knob: doc.querySelector<HTMLElement>(s.knob),
    bar: doc.querySelector<HTMLElement>(s.bar),
    dragging: isSeekDragging(site, doc),
  };
}

/** The user drags the seek bar (cheap enough to ask every frame). */
export function isSeekDragging(site: Site, doc: ParentNode = document): boolean {
  const { dragging } = TIME_SELECTORS[site];
  return dragging !== null && doc.querySelector(dragging) !== null;
}

/** The player's own buffering spinner (both sites): hidden by an inline `display: none`, shown by setting `display: block`. */
export function findSpinner(doc: ParentNode = document): HTMLElement | null {
  return doc.querySelector<HTMLElement>('#movie_player .ytp-spinner');
}

/** Lyrics hooks (F1 / F2). */
const LYRICS_SELECTORS = {
  /** Player control bars that get the lyrics toggle button. */
  controls: {
    youtube: '#movie_player .ytp-right-controls',
    ytmusic: 'ytmusic-player-bar .right-controls-buttons',
  } satisfies Record<Site, string>,
  ytmusic: {
    /** Up next / Lyrics / Related. Labels are localised, so we go by position. */
    tabs: 'ytmusic-player-page tp-yt-paper-tab',
    lyricsTabIndex: 1,
    /** Container that shows the selected tab's content. */
    tabContent: 'ytmusic-player-page #tab-renderer',
  },
} as const;

export function findYtmLyricsTab(doc: ParentNode = document): HTMLElement | null {
  const tabs = doc.querySelectorAll<HTMLElement>(LYRICS_SELECTORS.ytmusic.tabs);
  return tabs[LYRICS_SELECTORS.ytmusic.lyricsTabIndex] ?? null;
}

/** The YT Music page that holds the Up next / Lyrics / Related tabs. */
const YTM_PLAYER_PAGE = 'ytmusic-player-page';

/**
 * True when DOM mutations touch the player page (its tabs or content) or add / remove the page itself.
 * The rest of YT Music churns constantly (player bar, shelves, menus) and says nothing about the Lyrics tab.
 */
export function touchesYtmPlayerPage(records: readonly MutationRecord[]): boolean {
  const isPage = (n: Node) => n instanceof Element && (n.matches(YTM_PLAYER_PAGE) || n.querySelector(YTM_PLAYER_PAGE) !== null);
  return records.some(
    (r) =>
      (r.target instanceof Element && r.target.closest(YTM_PLAYER_PAGE) !== null) ||
      (r.type === 'childList' && (Array.from(r.addedNodes).some(isPage) || Array.from(r.removedNodes).some(isPage))),
  );
}

export function findYtmTabContent(doc: ParentNode = document): HTMLElement | null {
  return doc.querySelector<HTMLElement>(LYRICS_SELECTORS.ytmusic.tabContent);
}

export function isTabSelected(tab: Element): boolean {
  return tab.getAttribute('aria-selected') === 'true' || tab.classList.contains('iron-selected');
}

/** YT Music greys out the Lyrics tab when it has no lyrics of its own. Re-enable it when we do. */
export function enableTab(tab: HTMLElement): void {
  tab.removeAttribute('disabled');
  tab.setAttribute('aria-disabled', 'false');
  (tab as HTMLElement & { disabled?: boolean }).disabled = false;
}

export function findLyricsControls(site: Site, doc: ParentNode = document): HTMLElement | null {
  return doc.querySelector<HTMLElement>(LYRICS_SELECTORS.controls[site]);
}

/** The player's CC button (youtube.com only; YT Music has none in the same place). */
export const CC_BUTTON_SELECTOR = '.ytp-subtitles-button';

/** State of the CC button; null when it is missing or not shown (no captions, ad, player not ready). */
export function getCaptionsButtonState(doc: Document = document): 'on' | 'off' | null {
  const b = doc.querySelector<HTMLElement>(CC_BUTTON_SELECTOR);
  if (!b || b.hidden || b.style.display === 'none') return null;
  const pressed = b.getAttribute('aria-pressed');
  return pressed === 'true' ? 'on' : pressed === 'false' ? 'off' : null;
}

/** Press the CC button. */
export function clickCaptionsButton(doc: Document = document): void {
  doc.querySelector<HTMLElement>(CC_BUTTON_SELECTOR)?.click();
}

/**
 * Call `cb(on)` when the CC button's aria-pressed changes, whatever caused it (click, "c" key, settings menu).
 * One observer for the page's lifetime: it matches the button by selector, so it survives
 * the player re-creating its controls and SPA navigation. Returns a disconnect function.
 */
export function onCaptionsButtonChange(cb: (on: boolean) => void, root: Document = document): () => void {
  const pressed = (el: Element) => el.getAttribute('aria-pressed') === 'true';
  const was = new WeakMap<Element, boolean>();
  const seed = root.querySelector(CC_BUTTON_SELECTOR);
  if (seed) was.set(seed, pressed(seed));
  const obs = new MutationObserver((records) => {
    for (const r of records) {
      const el = r.target as Element;
      if (r.attributeName !== 'aria-pressed' || !el.matches?.(CC_BUTTON_SELECTOR)) continue;
      const now = pressed(el);
      if (was.get(el) !== now) cb(now);
      was.set(el, now);
    }
  });
  obs.observe(root.documentElement, { subtree: true, attributes: true, attributeFilter: ['aria-pressed'] });
  return () => obs.disconnect();
}

/** Call `cb` when the CC button's aria-pressed goes from not-true to true. */
export function onCaptionsButtonOn(cb: () => void, root: Document = document): () => void {
  return onCaptionsButtonChange((on) => on && cb(), root);
}

export const HIDE_CAPTIONS_STYLE_ID = 'all-mixer-hide-yt-captions';

/**
 * Pure display toggle for YouTube's own caption overlay (it does not sync with our lyrics).
 * Leaves the CC button and caption state alone. Idempotent: at most one style element.
 */
export function setYtCaptionsHidden(hidden: boolean, doc: Document = document): void {
  const existing = doc.getElementById(HIDE_CAPTIONS_STYLE_ID);
  if (!hidden) {
    existing?.remove();
    return;
  }
  if (existing) return;
  const style = doc.createElement('style');
  style.id = HIDE_CAPTIONS_STYLE_ID;
  style.textContent = '.ytp-caption-window-container, .caption-window { display: none !important; }';
  (doc.head ?? doc.documentElement).append(style);
}

/** Karaoke text hooks: the player element the video lives in, and (www only) the control bar over its bottom edge. */
const PLAYER_SELECTORS = {
  player: { youtube: '#movie_player', ytmusic: 'ytmusic-player #movie_player, #movie_player' } satisfies Record<Site, string>,
  /** On YT Music the player bar is outside the player, so there is no inset. */
  controlBar: { youtube: '.ytp-chrome-bottom', ytmusic: null } satisfies Record<Site, string | null>,
} as const;

/**
 * Where the karaoke root is mounted. On YT Music the player is a stacking context under `#song-media-window`
 * (the video-mode overlay), so the root is mounted in `ytmusic-player` above it, sized to the player rect.
 */
export const KARAOKE_MOUNT = {
  youtube: { host: null, zIndex: 10 },
  ytmusic: { host: 'ytmusic-player', zIndex: 1000 },
} as const satisfies Record<Site, { host: string | null; zIndex: number }>;

export function findKaraokeHost(site: Site, player: HTMLElement): HTMLElement {
  const host = KARAOKE_MOUNT[site].host;
  const outer = (host && player.closest<HTMLElement>(host)) || player;
  // Only the fullscreen element's subtree is painted in fullscreen: if it is the player itself, mount inside it.
  const fs = player.ownerDocument.fullscreenElement;
  return fs && !fs.contains(outer) && fs.contains(player) ? player : outer;
}

export function findPlayer(site: Site, doc: ParentNode = document): HTMLElement | null {
  return doc.querySelector<HTMLElement>(PLAYER_SELECTORS.player[site]);
}

/** Classes the player carries while it plays an ad. */
const AD_PLAYER_SELECTOR = '.ad-showing, .ad-interrupting';

export function isAdShowing(player: Element): boolean {
  return player.matches(AD_PLAYER_SELECTOR);
}

/**
 * The player cannot play: the media element failed, or YouTube's player drew its error screen (`.ytp-error`, which its code creates
 * in the player's error state and removes when it leaves it). Not the error's text, which is translated.
 */
export function isPlayerFailed(player: Element | null, video: HTMLMediaElement): boolean {
  return !!video.error || !!player?.querySelector('.ytp-error');
}

export function findControlBar(site: Site, player: ParentNode): HTMLElement | null {
  const selector = PLAYER_SELECTORS.controlBar[site];
  return selector ? player.querySelector<HTMLElement>(selector) : null;
}

/** www player settings menu (gear): we add our own rows to its main panel and open our own submenu panels. */
export const SETTINGS_SELECTORS = {
  button: '.ytp-settings-button',
  popup: '.ytp-popup.ytp-settings-menu',
  panel: '.ytp-panel',
  panelMenu: '.ytp-panel-menu',
  menuItem: '.ytp-menuitem',
  menuItemLabel: '.ytp-menuitem-label',
  menuItemContent: '.ytp-menuitem-content',
  panelHeader: '.ytp-panel-header',
  backButton: '.ytp-panel-back-button',
} as const;

export function findSettingsButton(root: ParentNode = document): HTMLElement | null {
  return root.querySelector<HTMLElement>(SETTINGS_SELECTORS.button);
}

export function findSettingsPopup(root: ParentNode = document): HTMLElement | null {
  return root.querySelector<HTMLElement>(SETTINGS_SELECTORS.popup);
}

/** The main panel's item list: the first panel without a back-button header and not one of ours (`ownAttr`). */
export function findSettingsMainMenu(popup: ParentNode, ownAttr: string): HTMLElement | null {
  for (const panel of popup.querySelectorAll<HTMLElement>(SETTINGS_SELECTORS.panel)) {
    if (panel.hasAttribute(ownAttr) || panel.querySelector(SETTINGS_SELECTORS.panelHeader)) continue;
    const menu = panel.querySelector<HTMLElement>(SETTINGS_SELECTORS.panelMenu);
    if (menu) return menu;
  }
  return null;
}
