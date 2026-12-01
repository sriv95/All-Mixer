import { HOLD_ATTR, PAUSE_REQUEST_EVENT, WARMUP_HOLD_EVENT } from '../shared/bridge';

/**
 * Holds a playing video for the ML warm-up (10 to 40 s) without telling the player: it keeps showing "playing"
 * (pause button, no paused state, no replay screen) behind our spinner, and picks up again when the video resumes.
 * A real browser check showed YouTube stays in its playing state with no error through a 38 s hold.
 *
 * Our own pause() fires a `pause` event; a capture listener on window stops it before the player sees it.
 * If the user presses pause meanwhile, the player calls pause() on an element that is already paused: the page bridge
 * reports it, we let the player see a `pause` at last, and the video stays paused when the warm-up ends.
 */
export class WarmupHold {
  private held: HTMLMediaElement | null = null;
  private swallow = false;
  private clearSwallow: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly getVideo: () => HTMLMediaElement | null,
    /** The hold ended without `release()`: the user paused. */
    private readonly onUserPause: () => void = () => {},
    /** `active` changed (hold started, released, or ended by the user): the spinner follows this, nothing else. */
    private readonly onActiveChange: (active: boolean) => void = () => {},
  ) {
    window.addEventListener('pause', this.onPause, true);
    window.addEventListener(PAUSE_REQUEST_EVENT, this.onPauseRequest, true);
  }

  get active(): boolean {
    return this.held !== null;
  }

  /**
   * Pause a playing video out of sight. A video that is not playing is left alone. Called again while held, it pauses
   * the video once more if something started it (a new song, play after a user pause).
   * `rewindMs` (the picture delay in force when the hold begins): the video goes back by it, to what the user has seen
   * and heard so far; the sound separated at the new delay then starts there, so nothing is skipped or heard twice.
   */
  hold(rewindMs = 0, pictureS: number | null = null): void {
    const video = this.getVideo();
    if (!video || video.paused) return;
    const was = this.held !== null;
    if (this.held && this.held !== video) this.held.removeAttribute(HOLD_ATTR);
    this.held = video;
    video.setAttribute(HOLD_ATTR, ''); // the page bridge refuses the player's play() while this is set
    if (!was) this.onActiveChange(true);
    this.swallow = true;
    // The event is queued, not sent in pause(): never let the flag outlive it.
    this.clearSwallow = setTimeout(() => (this.swallow = false), 1000);
    video.pause();
    // The player must not see a pause, but the delayed overlay does: it freezes its queue instead of playing it out.
    video.dispatchEvent(new Event(WARMUP_HOLD_EVENT));
    if (was) return;
    const videoS = video.currentTime;
    const heardS = Math.max(0, videoS - rewindMs / 1000);
    console.info('[All Mixer!] warm-up hold', { oldDelayMs: rewindMs, videoS, pictureS, heardS });
    if (rewindMs > 0) video.currentTime = heardS;
  }

  /** Resume what `hold()` paused. */
  release(): void {
    const video = this.held;
    this.held = null;
    video?.removeAttribute(HOLD_ATTR);
    if (video) this.onActiveChange(false);
    if (video) console.info('[All Mixer!] warm-up release', { videoS: video.currentTime });
    if (video) void video.play().catch(() => {}); // autoplay rules can refuse; the user presses play then
  }

  destroy(): void {
    clearTimeout(this.clearSwallow);
    this.held?.removeAttribute(HOLD_ATTR);
    window.removeEventListener('pause', this.onPause, true);
    window.removeEventListener(PAUSE_REQUEST_EVENT, this.onPauseRequest, true);
  }

  private readonly onPause = (e: Event): void => {
    if (!this.swallow || e.target !== this.held) return;
    this.swallow = false;
    clearTimeout(this.clearSwallow);
    e.stopImmediatePropagation();
  };

  private readonly onPauseRequest = (e: Event): void => {
    const video = this.held;
    if (!video || e.target !== video) return;
    this.held = null;
    video.removeAttribute(HOLD_ATTR);
    this.onActiveChange(false);
    video.dispatchEvent(new Event('pause')); // the player and our hold handlers see the pause now
    this.onUserPause();
  };
}
