import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentStatus } from '../shared/messages';

// The composition root with its audio parts replaced: only the status answer and the badge reports are under test.
const fake = vi.hoisted(() => ({
  chain: { sepState: 'off', sepError: undefined as string | undefined, onStateChange: () => {}, engine: 'bypass', videoDelayMs: 0, latencyCbs: [] as Array<(info: { engine: string; videoDelayMs?: number }, at: number) => void> },
  spinner: new Map<string, string>(),
  overlays: [] as Array<{ delayMs: number }>,
  selector: { status: { state: 'off' } as { state: string; cause?: string }, onChange: null as ((c: unknown) => void) | null },
}));
vi.mock('./audio/master-chain', () => ({
  MasterChain: class {
    state = 'idle';
    requestedGain = 1;
    error = undefined;
    get latency() {
      return { processingMs: 0, videoDelayMs: fake.chain.videoDelayMs, engine: fake.chain.engine };
    }
    constructor(onStateChange: () => void) {
      fake.chain.onStateChange = onStateChange;
    }
    get separationState() {
      return fake.chain.sepState;
    }
    get separationError() {
      return fake.chain.sepError;
    }
    setVideo() {}
    setGain() {}
    setEffects() {}
    setSeparation() {}
    setPreloadActive() {}
    onLatencyChange(cb: (info: { engine: string; videoDelayMs?: number }, at: number) => void) {
      fake.chain.latencyCbs.push(cb);
    }
    whenAudible() {}
  },
}));
vi.mock('./video-delay/delayed-video', () => ({
  DelayedVideo: class {
    state = 'on';
    delayMs = 0;
    constructor() {
      fake.overlays.push(this);
    }
    setDelay(ms: number) {
      this.delayMs = ms;
    }
    presentedTime() {
      return 98;
    }
    presentedBusy() {
      return false;
    }
    whenNewFrame() {
      return () => {};
    }
    setBudget() {}
    destroy() {}
  },
}));
vi.mock('./spinner', () => ({
  PlayerSpinner: class {
    set(reason: string, text: string | null) {
      if (text === null) fake.spinner.delete(reason);
      else fake.spinner.set(reason, text);
    }
  },
}));
vi.mock('./audio/engine-select', () => ({
  EngineSelector: class {
    get status() {
      return fake.selector.status;
    }
    set onChange(cb: ((c: unknown) => void) | null) {
      fake.selector.onChange = cb;
    }
    update() {}
    reload() {}
  },
}));

type Listener = (msg: { type: string }, sender: unknown, sendResponse: (r: unknown) => void) => boolean;
let listener: Listener;
let sendMessage: ReturnType<typeof vi.fn>;

async function load(o: { video: boolean; top?: boolean; mode?: string; tag?: string }) {
  vi.resetModules();
  document.body.innerHTML = o.video ? `<${o.tag ?? 'audio'}></${o.tag ?? 'audio'}>` : '';
  sendMessage = vi.fn((m: { type: string }) => Promise.resolve(m.type === 'get-my-tab-settings' ? { mode: o.mode ?? 'default' } : undefined));
  vi.stubGlobal('chrome', {
    runtime: { sendMessage, onMessage: { addListener: (l: Listener) => (listener = l) } },
    storage: { onChanged: { addListener: vi.fn() } },
  });
  if (o.top === false) vi.stubGlobal('top', {});
  await import('./content');
  await vi.waitFor(() => expect(sendMessage).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 10));
}

/** What the popup would get from this frame: the first answer, or nothing. */
function ask(): { answered: () => ContentStatus | undefined; keptOpen: boolean } {
  let got: ContentStatus | undefined;
  const keptOpen = listener({ type: 'get-status' }, {}, (r) => (got = r as ContentStatus));
  return { answered: () => got, keptOpen };
}
const badges = () => sendMessage.mock.calls.map((c) => c[0]).filter((m: { type: string }) => m.type === 'set-badge').map((m: { view: unknown }) => m.view);

beforeEach(() => {
  fake.chain.sepState = 'off';
  fake.chain.sepError = undefined;
  fake.selector.status = { state: 'off' };
  fake.chain.engine = 'bypass';
  fake.chain.videoDelayMs = 0;
  fake.chain.latencyCbs = [];
  fake.spinner.clear();
});
afterEach(() => {
  // Earlier loads of content.ts stay alive on window and find the next test's element: let each one's armed hold end.
  for (const cb of fake.chain.latencyCbs) cb({ engine: 'ml' }, 0);
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('get-status in a page with several frames', () => {
  it('a frame with media answers at once', async () => {
    await load({ video: true });
    expect(ask().answered()?.videoFound).toBe(true);
  });

  it('a frame without media stays silent, so it cannot win the popup\'s race against the frame that has the media', async () => {
    await load({ video: false, top: false });
    const q = ask();
    await new Promise((r) => setTimeout(r, 300));
    expect(q.answered()).toBeUndefined();
  });

  it('the top frame without media answers late, after a frame with media had its chance', async () => {
    await load({ video: false });
    const q = ask();
    expect(q.answered()).toBeUndefined();
    expect(q.keptOpen).toBe(true);
    await vi.waitFor(() => expect(q.answered()?.videoFound).toBe(false), { timeout: 1000 });
  });
});

describe('toolbar badge', () => {
  it('follows the engine choice', async () => {
    await load({ video: true, mode: 'separate' });
    fake.chain.sepState = 'on';
    fake.selector.status = { state: 'on' };
    fake.selector.onChange!(fake.selector.status);
    expect(badges().at(-1)).toMatchObject({ kind: 'live' });
  });

  it('shows the stop when the separator fails after the engine choice', async () => {
    await load({ video: true, mode: 'separate' });
    fake.chain.sepState = 'on';
    fake.selector.status = { state: 'on' };
    fake.selector.onChange!(fake.selector.status);
    fake.chain.sepState = 'error';
    fake.chain.sepError = 'separator stopped';
    fake.chain.onStateChange();
    expect(badges().at(-1)).toEqual({ kind: 'error', cause: 'separator stopped' });
  });
});

describe('warm-up hold', () => {
  let el: HTMLMediaElement;
  let paused: boolean;
  const choose = (state: string) => {
    fake.selector.status = { state };
    fake.selector.onChange?.({ state });
  };
  /** The worklet answers the engine switch: the picture delay for the separated sound is set from this. */
  const engineAnswers = () => {
    fake.chain.engine = 'ml';
    for (const cb of fake.chain.latencyCbs) cb({ engine: 'ml' }, performance.now());
  };

  beforeEach(async () => {
    await load({ video: true });
    el = document.querySelector('audio')!;
    paused = false;
    Object.defineProperty(el, 'paused', { get: () => paused, configurable: true });
    el.pause = () => {
      paused = true;
      queueMicrotask(() => el.dispatchEvent(new Event('pause')));
    };
    el.play = () => {
      paused = false;
      el.dispatchEvent(new Event('playing'));
      return Promise.resolve();
    };
  });

  it('keeps the video held until the separated sound path answers, so no picture plays against a silent gap', async () => {
    choose('warming');
    await Promise.resolve();
    expect(paused).toBe(true);
    expect(fake.spinner.has('warmup')).toBe(true);
    choose('on'); // the engine switch is posted to the worklet; its answer (and the picture delay) is not here yet
    expect(paused).toBe(true);
    expect(fake.spinner.has('warmup')).toBe(true);
    engineAnswers();
    expect(paused).toBe(false);
    expect(fake.spinner.has('warmup')).toBe(false);
  });

  it('holds playback that starts between the engine switch and its answer', async () => {
    choose('warming');
    await Promise.resolve();
    choose('on');
    paused = false; // a new song starts
    el.dispatchEvent(new Event('playing'));
    await Promise.resolve();
    expect(paused).toBe(true);
    engineAnswers();
    expect(paused).toBe(false);
  });

  it('holds a play that starts after the engine switch when the video was paused during the warm-up', async () => {
    paused = true; // the user had paused: warming holds nothing
    choose('warming');
    choose('on'); // the answer is still to come
    paused = false; // the user presses play now
    el.dispatchEvent(new Event('playing'));
    await Promise.resolve();
    expect(paused).toBe(true);
    expect(fake.spinner.has('warmup')).toBe(true);
    engineAnswers();
    expect(paused).toBe(false);
    expect(fake.spinner.has('warmup')).toBe(false);
  });

  it('releases at once when separation did not start', async () => {
    choose('warming');
    await Promise.resolve();
    choose('unavailable');
    expect(paused).toBe(false);
    expect(fake.spinner.has('warmup')).toBe(false);
  });
});

describe('engine drops from ML to bypass mid-video', () => {
  let el: HTMLVideoElement;
  let paused: boolean;
  let time: number;
  const choose = (state: string, cause?: string) => {
    fake.selector.status = { state, cause };
    fake.selector.onChange?.({ state, cause });
  };
  /** The worklet confirms an engine: the delay of the graph moves, listeners run in subscription order. */
  const engineAnswers = (engine: 'ml' | 'bypass', videoDelayMs: number) => {
    fake.chain.engine = engine;
    fake.chain.videoDelayMs = videoDelayMs;
    for (const cb of fake.chain.latencyCbs) cb({ engine, videoDelayMs }, performance.now());
  };

  beforeEach(async () => {
    await load({ video: true, tag: 'video', mode: 'separate' });
    el = document.querySelector('video')!;
    paused = false;
    time = 120;
    Object.defineProperty(el, 'paused', { get: () => paused, configurable: true });
    Object.defineProperty(el, 'currentTime', { get: () => time, set: (v: number) => (time = v), configurable: true });
    el.pause = () => {
      paused = true;
      queueMicrotask(() => el.dispatchEvent(new Event('pause')));
    };
    el.play = () => {
      paused = false;
      el.dispatchEvent(new Event('playing'));
      return Promise.resolve();
    };
    choose('warming');
    choose('on');
    engineAnswers('ml', 2060); // the picture now trails by the ML delay
    paused = false;
    time = 120;
  });

  it('a runtime stop rewinds by the old delay and holds until the bypass delay is applied, so the picture does not skip ahead', async () => {
    fake.chain.engine = 'bypass'; // the worklet has already changed engine when the selector hears it
    choose('stopped', 'ML missed its deadline');
    await Promise.resolve();
    expect(paused).toBe(true);
    expect(time).toBeCloseTo(120 - 2.06, 3);
    expect(fake.spinner.has('warmup')).toBe(true);
    engineAnswers('bypass', 53);
    expect(paused).toBe(false);
    expect(fake.spinner.has('warmup')).toBe(false);
  });

  it('keeps the old picture delay through a warm-up restart until ML answers, so no early frame plays ahead of the silent sound', async () => {
    const overlay = fake.overlays[fake.overlays.length - 1];
    expect(overlay.delayMs).toBeGreaterThan(2000);
    choose('warming'); // restart (e.g. a delay change): the engine is bypass again, 53 ms of graph delay
    fake.chain.engine = 'bypass';
    fake.chain.videoDelayMs = 53;
    el.dispatchEvent(new Event('durationchange', { bubbles: true })); // any settings push while warming
    expect(overlay.delayMs).toBeGreaterThan(2000);
    choose('on');
    engineAnswers('ml', 1000); // the new delay is applied before the hold ends
    expect(overlay.delayMs).toBeGreaterThan(900);
    expect(overlay.delayMs).toBeLessThan(1100);
    expect(fake.spinner.has('warmup')).toBe(false);
  });

  it('a warm-up whose ML answer never comes releases with the bypass picture delay, not the old ML one', async () => {
    vi.useFakeTimers();
    try {
      const overlay = fake.overlays[fake.overlays.length - 1];
      expect(overlay.delayMs).toBeGreaterThan(2000);
      choose('warming'); // restart: the engine is bypass again
      fake.chain.engine = 'bypass';
      fake.chain.videoDelayMs = 53;
      choose('on'); // armed: waits for the ML answer
      engineAnswers('bypass', 53); // only a bypass latency event during the hold, the ML answer never comes
      vi.advanceTimersByTime(2100);
      expect(fake.spinner.has('warmup')).toBe(false);
      expect(overlay.delayMs).toBeLessThan(100);
    } finally {
      vi.useRealTimers();
    }
  });

  it('turning Separate off from ML does the same', async () => {
    choose('off');
    await Promise.resolve();
    expect(paused).toBe(true);
    expect(time).toBeCloseTo(120 - 2.06, 3);
    engineAnswers('bypass', 53);
    expect(paused).toBe(false);
  });
});
