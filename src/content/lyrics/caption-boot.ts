/**
 * Start of each video on youtube.com: the player only gives us its caption data (and the token we need to
 * fetch it) once CC has been on, so lyrics from captions need CC on for a moment.
 *
 * - CC was already on: leave everything alone (`onInitial(true)`).
 * - CC was off: turn it on to load the captions, tell `onInitial(false)` (the caller keeps YouTube's caption
 *   text hidden), and turn CC off again once the captions arrived. The user can turn CC on later to see them.
 */
export interface CaptionBootDeps {
  /** CC button state; null while there is no usable button (player loading, ad, video without captions). */
  state(): 'on' | 'off' | null;
  /** Press the CC button. */
  toggle(): void;
  /** CC state at the start of the video, called once per `start`. */
  onInitial(wasOn: boolean): void;
}

const POLL_MS = 300;
const GIVE_UP_MS = 15_000;
/** After the captions event: time for the lyrics to be fetched and aligned before CC goes off. */
const RESTORE_DELAY_MS = 1500;
/** No captions event after turning CC on: restore anyway. */
const RESTORE_FALLBACK_MS = 10_000;
/** A CC change this soon after our own press is ours, not the user's. */
const OWN_WINDOW_MS = 2000;

export class CaptionBoot {
  private videoId: string | null = null;
  private poll: ReturnType<typeof setTimeout> | undefined;
  private restore: ReturnType<typeof setTimeout> | undefined;
  private restoring = false;
  private ownAt = -Infinity;
  /** Our press has not shown up as a CC state change yet. */
  private ownPending = false;

  constructor(
    private readonly deps: CaptionBootDeps,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** A new video: read the CC state once the button is ready. */
  start(videoId: string): void {
    this.cancel();
    this.videoId = videoId;
    const until = this.now() + GIVE_UP_MS;
    const tick = (): void => {
      this.poll = undefined;
      const s = this.deps.state();
      if (s) {
        this.deps.onInitial(s === 'on');
        if (s === 'off') {
          this.press();
          this.restoring = true;
          this.restore = setTimeout(() => this.restoreOff(), RESTORE_FALLBACK_MS);
        }
        return;
      }
      if (this.now() < until) this.poll = setTimeout(tick, POLL_MS);
    };
    tick();
  }

  /** The player loaded the captions of `videoId`. */
  captionsLoaded(videoId: string): void {
    if (!this.restoring || videoId !== this.videoId) return;
    clearTimeout(this.restore);
    this.restore = setTimeout(() => this.restoreOff(), RESTORE_DELAY_MS);
  }

  /** True while we have CC on and wait to turn it off again. */
  get restoringOff(): boolean {
    return this.restoring;
  }

  /** True while a boot waits for the CC button or for the captions (a new start would fight it). */
  get running(): boolean {
    return this.poll !== undefined || this.restoring;
  }

  /** True shortly after our own press: a CC change then is not the user's. */
  isOwnChange(): boolean {
    return this.now() - this.ownAt < OWN_WINDOW_MS;
  }

  /**
   * The CC state changed (any cause: click, "c" key, settings menu). Ours (the first change within
   * OWN_WINDOW_MS of our press) is ignored; anything else is the user's: from now on they decide.
   * Returns true when it was the user's.
   */
  ccChanged(): boolean {
    if (this.ownPending && this.isOwnChange()) {
      this.ownPending = false;
      return false;
    }
    this.cancel();
    return true;
  }

  cancel(): void {
    clearTimeout(this.poll);
    clearTimeout(this.restore);
    this.poll = this.restore = undefined;
    this.restoring = false;
  }

  private restoreOff(): void {
    this.restore = undefined;
    if (!this.restoring) return;
    this.restoring = false;
    if (this.deps.state() === 'on') this.press();
  }

  private press(): void {
    this.ownAt = this.now();
    this.ownPending = true;
    this.deps.toggle();
  }
}

export interface BootInput {
  wanted: boolean;
  videoId: string | null;
  /** Stored lyrics prefs have been read: before that `wanted` comes from defaults and means nothing. */
  prefsLoaded: boolean;
  /** Video a boot was started for. */
  bootedFor: string | null;
  /** Video whose caption data arrived. */
  dataFor: string | null;
  /** Lyrics were just switched on. */
  lyricsTurnedOn: boolean;
  /** A boot is in progress. */
  running: boolean;
}

/** Start a caption boot now? Once per video, or again on lyrics toggle-on while that video still has no caption data. */
export function shouldStartBoot(i: BootInput): boolean {
  if (!i.wanted || !i.videoId || !i.prefsLoaded || i.running) return false;
  return i.bootedFor !== i.videoId || (i.lyricsTurnedOn && i.dataFor !== i.videoId);
}
