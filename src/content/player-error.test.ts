import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioTap } from '../export/fast-audio';
import { DEFAULT_LYRICS_PREFS } from '../shared/lyrics-prefs';
import { defaultExportOptions } from '../shared/export';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { ExportRunner } from './export-run';
import { PreloadRunner } from './preload-run';

// The boundaries the test environment has none of: the page bridge, the model frame and the encoders. Runners and engine are the real ones.
const page = vi.hoisted(() => ({ tap: undefined as AudioTap | undefined }));
vi.mock('./page-tap', () => ({ pageTap: async () => page.tap }));
vi.mock('../export/ml-session', () => ({ openMlSession: async () => ({ adapter: 'fake', dispose: () => {}, separator: {} }) }));
vi.mock('../export/encode', async (orig) => ({
  ...(await orig<typeof import('../export/encode')>()),
  mp3Sink: async () => ({ addAudio: async () => {}, finish: async () => null, cancel: async () => {} }),
}));

const store = () => ({ get: async () => null, put: async () => {}, dispose: () => {} }) as never;
const loadEngine = () => import('../export/engine');

let video: HTMLVideoElement;
let player: HTMLElement;

beforeEach(() => {
  vi.stubGlobal('chrome', { runtime: { getURL: (p: string) => p } });
  vi.stubGlobal('AudioBuffer', class {}); // the preload's memory is made before the sound is read
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  document.body.innerHTML = '<div id="movie_player"><video></video></div>';
  player = document.querySelector('#movie_player')!;
  video = player.querySelector('video')!;
  Object.defineProperty(video, 'duration', { value: 40, configurable: true });
  Object.defineProperty(video, 'currentSrc', { value: 'blob:video', configurable: true });
  video.pause = () => {};
  video.play = async () => {};
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** What happens to the page while the audio is being read from the player. */
function whileReading(happens: () => void): void {
  page.tap = {
    status: async () => {
      happens();
      return { usable: true, mime: 'audio/webm', covered: [[0, 10]], incomplete: [], bytes: 1 };
    },
    take: async () => null,
  };
}

/** YouTube's player gives up: it drops the source and draws its error screen. */
const playerFails = () => {
  player.insertAdjacentHTML('beforeend', '<div class="ytp-error" role="alert"></div>');
  video.dispatchEvent(new Event('emptied'));
};
const nextVideo = () => video.dispatchEvent(new Event('emptied'));

async function preloadError(): Promise<string | undefined> {
  const r = new PreloadRunner({ site: 'youtube', video: () => video, onChange: () => {}, exporting: () => false, loadEngine, persistent: store });
  r.start(DEFAULT_SETTINGS);
  await vi.waitFor(() => expect(r.running).toBe(false));
  return r.status(DEFAULT_SETTINGS).progress?.error;
}

async function exportError(): Promise<string | undefined> {
  const r = new ExportRunner({ site: 'youtube', video: () => video, lyrics: () => null, onChange: () => {}, loadEngine, persistent: store });
  const answer = r.start(defaultExportOptions(DEFAULT_SETTINGS, DEFAULT_LYRICS_PREFS));
  if (!answer.ok) return answer.error;
  await vi.waitFor(() => expect(r.running).toBe(false));
  return r.progress?.error;
}

describe.each([
  ['preload', preloadError],
  ['export', exportError],
] as const)('why a %s stopped', (what, run) => {
  it('the player failed: says so, not that the video changed', async () => {
    whileReading(playerFails);
    expect(await run()).toBe(`The video player stopped with an error during the ${what}. Reload the page and try again.`);
  });

  it('the media element failed (video.error, no error screen)', async () => {
    whileReading(() => {
      Object.defineProperty(video, 'error', { value: { code: 2 }, configurable: true });
      video.dispatchEvent(new Event('emptied'));
    });
    expect(await run()).toBe(`The video player stopped with an error during the ${what}. Reload the page and try again.`);
  });

  it('another video: says the video changed', async () => {
    whileReading(nextVideo);
    expect(await run()).toBe(`The video changed during the ${what}`);
  });

  it('an ad: says an ad interrupted', async () => {
    whileReading(() => player.classList.add('ad-showing'));
    expect(await run()).toMatch(/^An ad interrupted/);
  });

  it('a start on a player that already failed (no duration left) names the player', async () => {
    Object.defineProperty(video, 'duration', { value: NaN });
    player.insertAdjacentHTML('beforeend', '<div class="ytp-error"></div>');
    expect(await run()).toBe('The video player stopped with an error. Reload the page and try again.');
  });
});
