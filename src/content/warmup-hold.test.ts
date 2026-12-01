import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOLD_ATTR, PAUSE_REQUEST_EVENT, WARMUP_HOLD_EVENT } from '../shared/bridge';
import { WarmupHold } from './warmup-hold';

describe('WarmupHold', () => {
  let video: HTMLVideoElement;
  let hold: WarmupHold;
  let seen: string[];
  let userPaused: number;
  let paused: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    video = document.createElement('video');
    document.body.append(video);
    paused = false;
    Object.defineProperty(video, 'paused', { get: () => paused, configurable: true });
    // Like a browser: pause() queues the event.
    video.pause = () => {
      paused = true;
      queueMicrotask(() => video.dispatchEvent(new Event('pause')));
    };
    video.play = () => {
      paused = false;
      video.dispatchEvent(new Event('play'));
      video.dispatchEvent(new Event('playing'));
      return Promise.resolve();
    };
    seen = [];
    userPaused = 0;
    for (const e of ['pause', 'play', 'playing']) video.addEventListener(e, () => seen.push(e));
    hold = new WarmupHold(() => video, () => userPaused++);
  });
  afterEach(() => {
    hold.destroy();
    video.remove();
    vi.useRealTimers();
  });

  it('pauses without the player seeing a pause, and resumes with play', async () => {
    hold.hold();
    await Promise.resolve();
    expect(paused).toBe(true);
    expect(hold.active).toBe(true);
    expect(seen).toEqual([]);
    hold.release();
    expect(paused).toBe(false);
    expect(seen).toEqual(['play', 'playing']);
    expect(hold.active).toBe(false);
  });

  it('tells our own listeners about the hold, which the player never sees as a pause', async () => {
    const heard: string[] = [];
    video.addEventListener(WARMUP_HOLD_EVENT, () => heard.push('hold'));
    hold.hold();
    expect(heard).toEqual(['hold']);
    hold.hold(); // already held: nothing new
    expect(heard).toEqual(['hold']);
  });

  it('rewinds the video to what the user has seen and heard (T - old delay) when it takes the hold', async () => {
    video.currentTime = 100;
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    hold.hold(3000);
    expect(video.currentTime).toBeCloseTo(97, 5);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('hold'), expect.objectContaining({ oldDelayMs: 3000, heardS: 97 }));
    paused = false;
    hold.hold(3000); // re-armed while held: no second rewind
    expect(video.currentTime).toBeCloseTo(97, 5);
    log.mockRestore();
  });

  it('never rewinds below 0', () => {
    video.currentTime = 1;
    hold.hold(3000);
    expect(video.currentTime).toBe(0);
  });

  it('marks the video while held, so the page bridge refuses the player\'s own play(); unmarks on release and on a user pause', async () => {
    hold.hold();
    expect(video.hasAttribute(HOLD_ATTR)).toBe(true);
    hold.release();
    expect(video.hasAttribute(HOLD_ATTR)).toBe(false);
    paused = false;
    hold.hold();
    await Promise.resolve();
    video.dispatchEvent(new Event(PAUSE_REQUEST_EVENT));
    expect(video.hasAttribute(HOLD_ATTR)).toBe(false);
  });

  it('only swallows its own pause', async () => {
    hold.hold();
    await Promise.resolve();
    video.dispatchEvent(new Event('pause'));
    expect(seen).toEqual(['pause']);
  });

  it('leaves a video that is not playing alone', () => {
    paused = true;
    hold.hold();
    expect(hold.active).toBe(false);
    hold.release();
    expect(seen).toEqual([]);
  });

  it('pauses again when playback starts during the hold, and shows no pause to the player', async () => {
    hold.hold();
    await Promise.resolve();
    paused = false; // a new song starts
    hold.hold();
    await Promise.resolve();
    expect(paused).toBe(true);
    expect(seen).toEqual([]);
    expect(hold.active).toBe(true);
  });

  it('a pause click during the hold shows the pause and keeps the video paused after the warm-up', async () => {
    hold.hold();
    await Promise.resolve();
    video.dispatchEvent(new Event(PAUSE_REQUEST_EVENT));
    expect(seen).toEqual(['pause']);
    expect(userPaused).toBe(1);
    hold.release();
    expect(paused).toBe(true);
  });
});
