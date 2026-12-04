import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CaptionBoot, shouldStartBoot, type BootInput } from './caption-boot';

function setup(initial: 'on' | 'off' | null) {
  let state = initial;
  const toggle = vi.fn(() => {
    state = state === 'on' ? 'off' : 'on';
  });
  const onInitial = vi.fn();
  const boot = new CaptionBoot({ state: () => state, toggle, onInitial });
  return { boot, toggle, onInitial, setState: (s: 'on' | 'off' | null) => (state = s) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('CaptionBoot', () => {
  it('CC already on: does nothing', () => {
    const t = setup('on');
    t.boot.start('v1');
    expect(t.onInitial).toHaveBeenCalledWith(true);
    expect(t.toggle).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20_000);
    expect(t.toggle).not.toHaveBeenCalled();
  });

  it('CC off: turns it on, then off again after the captions loaded', () => {
    const t = setup('off');
    t.boot.start('v1');
    expect(t.onInitial).toHaveBeenCalledWith(false);
    expect(t.toggle).toHaveBeenCalledTimes(1);
    expect(t.boot.isOwnChange()).toBe(true);
    t.boot.captionsLoaded('v1');
    vi.advanceTimersByTime(1600);
    expect(t.toggle).toHaveBeenCalledTimes(2);
  });

  it('start again (mode toggle) with CC off: turns CC on once more and back off; restoringOff is true in between', () => {
    const t = setup('off');
    t.boot.start('v1');
    expect(t.boot.restoringOff).toBe(true);
    t.boot.captionsLoaded('v1');
    vi.advanceTimersByTime(1600);
    expect(t.boot.restoringOff).toBe(false);
    expect(t.toggle).toHaveBeenCalledTimes(2);
    t.boot.start('v1');
    expect(t.toggle).toHaveBeenCalledTimes(3);
    t.boot.captionsLoaded('v1');
    vi.advanceTimersByTime(1600);
    expect(t.toggle).toHaveBeenCalledTimes(4);
  });

  it('CC off and no captions event: turns it off after the fallback time', () => {
    const t = setup('off');
    t.boot.start('v1');
    vi.advanceTimersByTime(10_100);
    expect(t.toggle).toHaveBeenCalledTimes(2);
  });

  it('waits for the CC button to be ready', () => {
    const t = setup(null);
    t.boot.start('v1');
    vi.advanceTimersByTime(900);
    expect(t.onInitial).not.toHaveBeenCalled();
    t.setState('off');
    vi.advanceTimersByTime(400);
    expect(t.onInitial).toHaveBeenCalledWith(false);
  });

  it('a user press after our own window ends the boot: CC stays on', () => {
    const t = setup('off');
    t.boot.start('v1');
    vi.advanceTimersByTime(2500);
    expect(t.boot.ccChanged()).toBe(true);
    t.boot.captionsLoaded('v1');
    vi.advanceTimersByTime(20_000);
    expect(t.toggle).toHaveBeenCalledTimes(1);
  });

  it('a user CC change (any input: "c" key, menu) after our press as a state change: restore leaves it alone', () => {
    const t = setup('off');
    t.boot.start('v1');
    expect(t.boot.ccChanged()).toBe(false); // our press
    t.setState('off'); // user turns CC off with "c"
    expect(t.boot.ccChanged()).toBe(true);
    t.boot.captionsLoaded('v1');
    vi.advanceTimersByTime(20_000);
    expect(t.toggle).toHaveBeenCalledTimes(1);
    expect(t.boot.running).toBe(false);
  });

  it('a user CC change before any captions event also stops the 10 s fallback restore', () => {
    const t = setup('off');
    t.boot.start('v1');
    t.boot.ccChanged();
    vi.advanceTimersByTime(3000);
    t.boot.ccChanged(); // user changes CC in the settings menu
    vi.advanceTimersByTime(20_000);
    expect(t.toggle).toHaveBeenCalledTimes(1);
  });

  it('ignores captions of another video', () => {
    const t = setup('off');
    t.boot.start('v1');
    t.boot.captionsLoaded('v2');
    vi.advanceTimersByTime(1600);
    expect(t.toggle).toHaveBeenCalledTimes(1);
  });

  it('user press inside our own window still cancels the restore (CC stays on)', () => {
    const t = setup('off');
    t.boot.start('v1');
    expect(t.boot.ccChanged()).toBe(false); // our own press, seen as a state change
    vi.advanceTimersByTime(500);
    expect(t.boot.ccChanged()).toBe(true); // a second change inside the window is the user's
    t.boot.captionsLoaded('v1');
    vi.advanceTimersByTime(20_000);
    expect(t.toggle).toHaveBeenCalledTimes(1);
    expect(t.boot.running).toBe(false);
  });

  it('CC on before: never pressed, also not on the fallback timer', () => {
    const t = setup('on');
    t.boot.start('v1');
    t.boot.captionsLoaded('v1');
    vi.advanceTimersByTime(20_000);
    expect(t.toggle).not.toHaveBeenCalled();
    expect(t.boot.running).toBe(false);
  });
});

describe('shouldStartBoot', () => {
  const base: BootInput = { wanted: true, videoId: 'v1', prefsLoaded: true, bootedFor: null, dataFor: null, lyricsTurnedOn: false, running: false };
  it('no boot before the stored prefs are loaded', () => {
    expect(shouldStartBoot({ ...base, prefsLoaded: false })).toBe(false);
    expect(shouldStartBoot(base)).toBe(true);
  });
  it('once per video', () => {
    expect(shouldStartBoot({ ...base, bootedFor: 'v1' })).toBe(false);
  });
  it('toggle-on re-boots a video that has no caption data', () => {
    expect(shouldStartBoot({ ...base, bootedFor: 'v1', lyricsTurnedOn: true })).toBe(true);
  });
  it('toggle-on does not re-boot when the data arrived, or while a boot runs', () => {
    expect(shouldStartBoot({ ...base, bootedFor: 'v1', dataFor: 'v1', lyricsTurnedOn: true })).toBe(false);
    expect(shouldStartBoot({ ...base, bootedFor: 'v1', lyricsTurnedOn: true, running: true })).toBe(false);
  });
  it('not wanted: no boot', () => {
    expect(shouldStartBoot({ ...base, wanted: false })).toBe(false);
  });
});
