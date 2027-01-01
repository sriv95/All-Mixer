// Finds sound missing from a recording: a jump in the AudioData timestamps (capture times) that no pause, buffering or seek explains.

/** Timestamps of consecutive AudioData jitter by up to 8 ms in Chrome; the shortest real drop seen was 17.5 ms. */
const TOLERANCE_US = 15_000;
/** How far from a gap a pause / buffering / seek event may fire and still explain it. */
const BREAK_SLACK_US = 250_000;

export class GapDetector {
  private lost = 0;
  private end: number | null = null;
  /** Read time minus capture time at its smallest: what turns an event's time into a capture time. */
  private offset = Infinity;
  private readonly breaks: number[] = [];

  /** The player stopped or moved (pause, waiting, seeking), `atUs` on the clock of `readAtUs`. */
  markBreak(atUs: number): void {
    this.breaks.push(atUs);
  }

  add(timestampUs: number, frames: number, sampleRate: number, readAtUs: number): void {
    this.offset = Math.min(this.offset, readAtUs - timestampUs);
    const end = this.end;
    this.end = timestampUs + (frames / sampleRate) * 1e6;
    if (end === null || timestampUs - end <= TOLERANCE_US) return;
    const explained = this.breaks.some((b) => b - this.offset >= end - BREAK_SLACK_US && b - this.offset <= timestampUs + BREAK_SLACK_US);
    if (!explained) this.lost += timestampUs - end;
  }

  get lostSeconds(): number {
    return this.lost / 1e6;
  }
}
