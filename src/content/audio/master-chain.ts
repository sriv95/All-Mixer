import type { AudioState } from '../../shared/messages';
import {
  GEOMETRY,
  ML_SAMPLE_RATE,
  PARAM_DRUMS,
  PARAM_BASS,
  PARAM_GUITAR,
  PARAM_PIANO,
  PARAM_INSTRUMENTAL,
  PARAM_INSTRUMENTAL_PITCH,
  PARAM_OTHERS,
  PARAM_VOCAL,
  PARAM_VOCAL_PITCH,
  PITCH_LATENCY_SAMPLES,
  SEPARATOR_MODULE_PATH,
  SEPARATOR_PROCESSOR,
  type FromWorklet,
  type MlEngine,
  type MlGeometry,
  type MlReason,
  type ToWorklet,
} from '../../worklet/protocol';
import { toPerformanceTime, type EngineReason, type LatencyInfo, type LatencyListener } from './latency';
import type { AvProbe } from '../av-probe';
import { createEffects, hasEffects, NO_EFFECTS, type EffectsParams, type EffectsStage } from '../../shared/effects';
import { createLimiter } from './limiter';
import { CAPTURE_ATTR, CAPTURE_EVENT, VOLUME_EVENT, readElementGain } from '../../shared/element-volume';

/**
 * Audio graph for both modes:
 *
 *   <video> → MediaElementSource ─┬─ direct (gain) ───────────────────────┬→ effects (EQ + reverb) → master (0–6×) → limiter → destination
 *                                 └─ separator worklet (vocal/inst 0–6×) ─ sepOut (gain) ┘
 *
 * The element's own volume / muted are taken over by the MAIN-world hook (src/page/volume-hook.ts) while it is captured:
 * the element stays at 1 and `elemVol` (after the delay, before the master gain) applies what the page set.
 *
 * Default mode plays through `direct` with no added delay, until a pitch shift is asked for: then it runs through the
 * separator on the original mix (the worklet's pitch stage adds PITCH_LATENCY_SAMPLES, also in Separate mode). Separate mode
 * crossfades to the separator, which starts on the original mix (no delay) and
 * is ML_LATENCY_SAMPLES late once the ML engine runs (the worklet reports that
 * with an `engine` message). The worklet module is only loaded the first time Separate mode is used.
 *
 * The page's audio is left untouched until a non-unity gain or Separate mode is
 * first requested. After that the element stays routed through the graph (Web
 * Audio cannot undo createMediaElementSource), and 100 % is just unity gain.
 *
 * A MediaElementSource on a suspended AudioContext would mute the video, so we
 * only connect once the context is actually running. Chrome's autoplay policy
 * may need a click or key press on the page first; we listen for one.
 */

export interface SeparationRequest {
  on: boolean;
  /** Linear gains, 0–6. */
  vocal: number;
  instrumental: number;
  /** Split instrumental: gains of the drums, the guitar, the bass and the piano (the last two only with the all-stems model) and of the rest of the instrumental, on top of `instrumental` (default 1). */
  drums?: number;
  guitar?: number;
  bass?: number;
  piano?: number;
  others?: number;
  /** Pitch shift of the vocal and of the instrumental, semitones (default 0). Any shift routes the audio through the worklet, also with `on` false (then the gains above are ignored). */
  pitchVocal?: number;
  pitchInstrumental?: number;
}

const pitched = (r: SeparationRequest): boolean => !!r.pitchVocal || !!r.pitchInstrumental;

export type SeparationState = 'off' | 'loading' | 'on' | 'error';

/** Media events after which the separator holds stale audio (seek, ad break, source change). */
const FLUSH_EVENTS = ['seeking', 'emptied', 'loadstart'] as const;
/** Media events that pause / resume the separator's delay line instead of draining it. */
const HOLD_EVENTS = ['pause', 'ended'] as const;
const RELEASE_EVENT = 'playing';
/** Crossfade time constant (s); settles in ≈ 30 ms. */
const FADE_TAU = 0.006;
/** Margin between scheduling and the start of a ramp (s). */
const PRE_ROLL = 0.01;
/** Gain slider smoothing (s). */
const GAIN_TAU = 0.015;
/** Pitch steps glide (s). */
const PITCH_TAU = 0.04;
const DEVICE_POLL_MS = 2000;
/** Device latency moves smaller than this are jitter, not a change. */
const DEVICE_STEP_MS = 2;

const OFF: SeparationRequest = { on: false, vocal: 1, instrumental: 1 };

/** Set on the element when we route its audio. The DOM is shared, so another copy of the extension sees it. */
export const OWNER_ATTR = 'data-all-mixer-audio';

export const ERR_OTHER_COPY =
  'Another copy of All Mixer! already controls this video. Turn off the other copy in chrome://extensions, then reload the page.';
export const ERR_OTHER_OWNER =
  "Another extension or script already controls this video's audio. Turn it off for YouTube, then reload the page.";

export const ERR_CROSS_ORIGIN =
  'This site serves its media from another origin without CORS, so the browser would mute it in the mixer. The sound is left as it is.';

/** createMediaElementSource() outputs silence for no-CORS cross-origin media; blob/MSE and same-origin are fine. */
export function isOpaqueMedia(el: HTMLMediaElement): boolean {
  if (el.crossOrigin !== null || !/^https?:/.test(el.currentSrc)) return false;
  return new URL(el.currentSrc).origin !== location.origin;
}

export class MasterChain {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private fx: EffectsStage | null = null;
  /** Page volume × mute of the captured element, applied after the separator delay. */
  private elemVol: GainNode | null = null;
  private elemGain = 1;
  private effects: EffectsParams = NO_EFFECTS;
  private direct: GainNode | null = null;
  private sepOut: GainNode | null = null;
  /** Where the Preload Audio player plays into (src/content/audio/preload-player.ts); the page's own audio is silenced while it is the source. */
  private preloadOut: GainNode | null = null;
  private preloadOn = false;
  private sep: AudioWorkletNode | null = null;
  private sepLoading = false;
  private sepError: string | undefined;
  /** Separator output is (or is fading to be) what we hear. */
  private separating = false;
  /** Worklet is running the separator (stays on briefly after a fade-out). */
  private workletOn = false;
  /** Engine the worklet runs, and why (kept in step with its `engine` messages). */
  private engine: MlEngine = 'bypass';
  private engineReason: EngineReason = 'auto';
  private pendingMlPort: MessagePort | null = null;
  /** Geometry the worklet uses for the next ML stream, and the one whose delay the ML engine has now. */
  private mlGeometry: MlGeometry = GEOMETRY.mdx;
  private runGeometry: MlGeometry = GEOMETRY.mdx;
  private pendingEngine: { engine: MlEngine; reason: MlReason } | null = null;
  private offTimer: ReturnType<typeof setTimeout> | undefined;
  private audibleCb: (() => void) | null = null;
  private audibleTimer: ReturnType<typeof setTimeout> | undefined;
  private separation: SeparationRequest = OFF;
  private readonly listeners = new Set<LatencyListener>();
  private lastDeviceMs = 0;
  private readonly sources = new WeakMap<HTMLMediaElement, MediaElementAudioSourceNode>();
  private video: HTMLMediaElement | null = null;
  private targetGain = 1;
  private engaged = false;
  private lastError: string | undefined;
  private removeGestureListeners: (() => void) | null = null;
  private readonly onSeeking = (e: Event) => {
    this.probe?.trace('flush', {
      event: e.type,
      currentTime: this.video?.currentTime,
      paused: this.video?.paused,
      ctxTime: this.ctx?.currentTime,
      workletOn: this.workletOn,
    });
    this.flush();
  };
  private readonly onVolume = (e: Event) => {
    if (e.target instanceof Element) this.setElementGain(readElementGain(e.target));
  };
  private readonly onHold = () => this.setHold(true);
  private readonly onRelease = () => this.setHold(false);
  private readonly instanceId = Math.random().toString(36).slice(2);

  constructor(
    private readonly onStateChange: () => void = () => {},
    private readonly workletUrl: () => string = () => chrome.runtime.getURL(SEPARATOR_MODULE_PATH),
    private readonly probe: AvProbe | null = null,
  ) {}

  get state(): AudioState {
    if (this.lastError) return 'error';
    if (!this.engaged) return 'idle';
    if (this.ctx?.state !== 'running') return 'waiting-for-gesture';
    return this.video && this.sources.has(this.video) ? 'active' : 'idle';
  }

  /** Gain currently requested for the master stage (linear). */
  get requestedGain(): number {
    return this.targetGain;
  }

  /** Output delay the device adds, ms; 0 without a running context. */
  get deviceLatencyMs(): number {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return 0;
    return ((ctx.baseLatency || 0) + ((ctx as { outputLatency?: number }).outputLatency || 0)) * 1000;
  }

  get error(): string | undefined {
    return this.lastError;
  }

  get separationState(): SeparationState {
    if (this.sepError) return 'error';
    if (!this.separation.on) return 'off';
    return this.separating ? 'on' : 'loading';
  }

  get separationError(): string | undefined {
    return this.sepError;
  }

  /** Current total audio delay (D1). */
  get latency(): LatencyInfo {
    const sampleRate = this.ctx?.sampleRate ?? 48000;
    const processingSamples = !this.separating ? 0 : (this.engine === 'ml' ? this.runGeometry.latency : 0) + PITCH_LATENCY_SAMPLES;
    const processingMs = (processingSamples / sampleRate) * 1000;
    const deviceMs = this.deviceLatencyMs;
    return {
      engine: this.separating ? this.engine : 'bypass',
      reason: this.separating ? this.engineReason : 'auto',
      sampleRate,
      processingSamples,
      processingMs,
      deviceMs,
      videoDelayMs: processingMs + deviceMs,
    };
  }

  /** Subscribe to delay changes; returns the unsubscribe function. */
  onLatencyChange(cb: LatencyListener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /**
   * After a seek or a new video: calls `cb` once the audio that starts playing now is out of the speakers (the
   * delay line was emptied, so it is silent for the delay). One call at a time; returns the cancel function.
   * Without a running separator there is no delay: `cb` runs at once.
   */
  whenAudible(cb: () => void): () => void {
    this.cancelAudible();
    if (!this.workletOn) {
      this.audibleTimer = setTimeout(cb, 0);
    } else {
      this.audibleCb = cb;
      this.post({ type: 'expect-audio' });
    }
    return () => this.cancelAudible();
  }

  private cancelAudible(): void {
    this.audibleCb = null;
    clearTimeout(this.audibleTimer);
  }

  /** Drop audio buffered in the separator (seeks call this automatically). */
  flush(): void {
    if (this.workletOn) this.post({ type: 'flush' });
  }

  /** Freeze (pause) or resume the separator's delay line; sent to the worklet once it runs. */
  private setHold(on: boolean): void {
    this.probe?.trace('hold', { on, ctxTime: this.ctx?.currentTime, workletOn: this.workletOn });
    if (this.workletOn) this.post({ type: on ? 'hold' : 'release' });
  }

  /** Hand the worklet its channel to the ML worker (the port is transferred). */
  setMlPort(port: MessagePort): void {
    if (!this.sep) {
      this.pendingMlPort = port; // delivered once the worklet module has loaded
      return;
    }
    this.sep.port.postMessage({ type: 'ml-port', port } satisfies ToWorklet, [port]);
  }

  /** Block geometry for the next ML stream (the worklet applies it on the original mix); call before `setEngine('ml')`. */
  setMlGeometry(geometry: MlGeometry): void {
    this.mlGeometry = geometry;
    this.post({ type: 'geometry', geometry }); // before the worklet exists: sent when it loads
  }

  /** True when the graph can run the ML engine (context at the model rate, or not built yet). */
  canRunMl(): boolean {
    return !this.ctx || this.ctx.sampleRate === ML_SAMPLE_RATE;
  }

  /** Switch engine while separating. The worklet confirms with an `engine` message (and the delay event). */
  setEngine(engine: MlEngine, reason: MlReason): boolean {
    if (engine === 'bypass') this.pendingEngine = null;
    // The model has no resampler: ML only runs when the context is at the model rate.
    if (engine === 'ml' && this.ctx?.sampleRate !== ML_SAMPLE_RATE) return false;
    if (engine === 'ml') this.runGeometry = this.mlGeometry;
    if (this.workletOn) this.post({ type: 'engine', engine, reason });
    else this.pendingEngine = { engine, reason }; // applied once the separator has started
    return true;
  }

  setVideo(video: HTMLMediaElement): void {
    if (this.video !== video) {
      for (const e of FLUSH_EVENTS) this.video?.removeEventListener(e, this.onSeeking);
      for (const e of FLUSH_EVENTS) video.addEventListener(e, this.onSeeking);
      for (const e of HOLD_EVENTS) this.video?.removeEventListener(e, this.onHold);
      this.video?.removeEventListener(RELEASE_EVENT, this.onRelease);
      for (const e of HOLD_EVENTS) video.addEventListener(e, this.onHold);
      video.addEventListener(RELEASE_EVENT, this.onRelease);
    }
    const changed = this.video !== video;
    if (changed && this.video) this.releaseVolume(this.video);
    if (changed && this.sources.has(video)) this.captureVolume(video);
    this.video = video;
    if (changed) this.probe?.trace('video', { changed: true, paused: video.paused, workletOn: this.workletOn });
    // A swapped-in element fires no pause/playing event of its own: re-sync the freeze state.
    if (changed && this.workletOn) this.post({ type: video.paused ? 'hold' : 'release' });
    if (this.engaged) this.connectIfReady();
  }

  setGain(linear: number): void {
    this.targetGain = linear;
    if (!this.engaged && linear !== 1) this.engage();
    if (this.ctx && this.gain) {
      this.gain.gain.setTargetAtTime(linear, this.ctx.currentTime, GAIN_TAU);
    }
    this.logGains('master');
  }

  /** The page changed the captured element's volume or mute: applied here, after the delay, with the usual ramp. */
  private setElementGain(g: number): void {
    this.elemGain = g;
    if (this.ctx && this.elemVol) this.elemVol.gain.setTargetAtTime(g, this.ctx.currentTime, GAIN_TAU);
    this.logGains('element');
  }

  /** One line per gain change (a slider move, not per audio quantum): what the engine does and how much of the mix is the original. */
  private logGains(what: string): void {
    const s = this.separation;
    const bypass = this.separating ? (this.engine === 'ml' ? 0 : 1) : 1;
    console.info(
      `[All Mixer!] gain ${what}: engine=${this.engine} separating=${this.separating} bypass=${bypass} master=${this.targetGain} element=${this.elemGain}` +
        ` stems=v${s.vocal}/i${s.instrumental}`,
    );
  }

  /** Whole-mix EQ and reverb; anything but flat routes the audio through the graph, like a gain change. */
  setEffects(p: EffectsParams): void {
    this.effects = p;
    if (!this.engaged && hasEffects(p)) this.engage();
    this.fx?.set(p);
  }

  setSeparation(req: SeparationRequest): void {
    this.separation = { ...req };
    if (!req.on) {
      // Nothing may leak into the next turn-on: the host that owned this port is gone.
      this.pendingEngine = null;
      this.pendingMlPort?.close();
      this.pendingMlPort = null;
    }
    if (!this.engaged && (req.on || pitched(req))) this.engage();
    this.route();
  }

  private engage(): void {
    this.engaged = true;
    try {
      // Always the model rate: the worklet needs no resampler. Chrome resamples at the output.
      const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: ML_SAMPLE_RATE });
      const gain = new GainNode(ctx, { gain: this.targetGain });
      const limiter = createLimiter(ctx);
      const fx = createEffects(ctx, this.effects);
      const elemVol = new GainNode(ctx, { gain: this.elemGain });
      fx.output.connect(elemVol);
      elemVol.connect(gain);
      gain.connect(limiter.input);
      limiter.output.connect(ctx.destination);
      this.direct = new GainNode(ctx, { gain: 1 });
      this.sepOut = new GainNode(ctx, { gain: 0 });
      this.direct.connect(fx.input);
      this.sepOut.connect(fx.input);
      this.preloadOut = new GainNode(ctx, { gain: 0 });
      this.preloadOut.connect(fx.input);
      this.ctx = ctx;
      this.fx = fx;
      this.elemVol = elemVol;
      this.gain = gain;
      ctx.addEventListener('statechange', () => {
        this.connectIfReady();
        this.checkDeviceLatency();
        this.onStateChange();
      });
      // outputLatency changes at run time, e.g. when Bluetooth headphones connect.
      setInterval(() => this.checkDeviceLatency(), DEVICE_POLL_MS);
      this.applyPreload();
    } catch (e) {
      this.fail(e);
      return;
    }
    this.connectIfReady();
  }

  /** Bring the graph in line with `this.separation`. */
  private route(): void {
    const { ctx, sep, direct, sepOut } = this;
    if (!ctx || !direct || !sepOut) return;
    const { on } = this.separation;
    const want = (on || pitched(this.separation)) && !this.sepError;
    if (want && !sep) {
      this.loadSeparator(); // keeps playing through `direct` meanwhile
      return;
    }
    if (!sep) return;
    const now = ctx.currentTime;
    if (want) {
      // Only pitching (Default mode): the stem gains of the last Separate session do not apply.
      const gain = (v: number | undefined) => (on ? v ?? 1 : 1);
      this.logGains('stem');
      sep.parameters.get(PARAM_VOCAL)?.setTargetAtTime(gain(this.separation.vocal), now, GAIN_TAU);
      sep.parameters.get(PARAM_INSTRUMENTAL)?.setTargetAtTime(gain(this.separation.instrumental), now, GAIN_TAU);
      sep.parameters.get(PARAM_DRUMS)?.setTargetAtTime(gain(this.separation.drums), now, GAIN_TAU);
      sep.parameters.get(PARAM_GUITAR)?.setTargetAtTime(gain(this.separation.guitar), now, GAIN_TAU);
      sep.parameters.get(PARAM_BASS)?.setTargetAtTime(gain(this.separation.bass), now, GAIN_TAU);
      sep.parameters.get(PARAM_PIANO)?.setTargetAtTime(gain(this.separation.piano), now, GAIN_TAU);
      sep.parameters.get(PARAM_OTHERS)?.setTargetAtTime(gain(this.separation.others), now, GAIN_TAU);
      sep.parameters.get(PARAM_VOCAL_PITCH)?.setTargetAtTime(this.separation.pitchVocal ?? 0, now, PITCH_TAU);
      sep.parameters.get(PARAM_INSTRUMENTAL_PITCH)?.setTargetAtTime(this.separation.pitchInstrumental ?? 0, now, PITCH_TAU);
      if (this.separating) return;
      clearTimeout(this.offTimer);
      const start = now + PRE_ROLL;
      if (!this.workletOn) {
        // A fresh separator starts on the original mix (bypass, no delay): fade in at once.
        this.engine = 'bypass';
        this.engineReason = 'auto';
        this.post({ type: 'active', on: true });
        this.workletOn = true;
        if (this.video?.paused) this.post({ type: 'hold' });
        if (this.pendingEngine) this.post({ type: 'engine', ...this.pendingEngine });
        this.pendingEngine = null;
      }
      this.crossfade(sepOut, direct, start);
      this.separating = true;
      this.emitLatency(start);
    } else if (this.separating) {
      const start = now + PRE_ROLL;
      this.crossfade(direct, sepOut, start);
      this.separating = false;
      this.emitLatency(start);
      // Stop the separator (and its CPU cost) once the fade-out has settled.
      const offMs = (PRE_ROLL + 10 * FADE_TAU) * 1000 + 50;
      this.offTimer = setTimeout(() => {
        if (this.separating) return;
        this.post({ type: 'active', on: false });
        this.workletOn = false;
      }, offMs);
    }
    this.applyPreload();
    this.onStateChange();
  }

  /** The Preload Audio player's context and input, once the graph exists (`setPreloadActive` builds it). */
  get preloadBus(): { ctx: AudioContext; out: AudioNode } | null {
    return this.ctx && this.preloadOut ? { ctx: this.ctx, out: this.preloadOut } : null;
  }

  /**
   * The preloaded audio plays instead of the video's own sound (on) or not (off). The caller turns the live separator off first.
   * Needs the graph: this builds it, and the page's audio is then routed through it for good (like a gain change).
   */
  setPreloadActive(on: boolean): void {
    this.preloadOn = on;
    if (on && !this.engaged) this.engage();
    this.applyPreload();
  }

  private applyPreload(): void {
    const { ctx, direct, preloadOut } = this;
    if (!ctx || !direct || !preloadOut) return;
    const now = ctx.currentTime;
    preloadOut.gain.setTargetAtTime(this.preloadOn ? 1 : 0, now, FADE_TAU);
    if (this.preloadOn) direct.gain.setTargetAtTime(0, now, FADE_TAU);
    else if (!this.separating) direct.gain.setTargetAtTime(1, now, FADE_TAU);
  }

  private crossfade(fadeIn: GainNode, fadeOut: GainNode, start: number): void {
    const now = this.ctx!.currentTime;
    for (const [node, target] of [
      [fadeIn, 1],
      [fadeOut, 0],
    ] as const) {
      node.gain.cancelScheduledValues(now);
      node.gain.setTargetAtTime(target, start, FADE_TAU);
    }
  }

  private loadSeparator(): void {
    const ctx = this.ctx;
    if (!ctx || this.sepLoading) return;
    this.sepLoading = true;
    this.onStateChange();
    ctx.audioWorklet
      .addModule(this.workletUrl())
      .then(() => {
        const node = new AudioWorkletNode(ctx, SEPARATOR_PROCESSOR, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
          // Mono sources are up-mixed so the separator always sees L/R.
          channelCount: 2,
          channelCountMode: 'explicit',
          channelInterpretation: 'speakers',
        });
        node.port.onmessage = (e: MessageEvent<FromWorklet>) => this.onWorkletMessage(e.data);
        node.addEventListener('processorerror', () => this.failSeparation(new Error('separator stopped')));
        node.connect(this.sepOut!);
        const source = this.video && this.sources.get(this.video);
        source?.connect(node);
        this.sep = node;
        if (this.mlGeometry !== GEOMETRY.mdx) node.port.postMessage({ type: 'geometry', geometry: this.mlGeometry } satisfies ToWorklet); // the worklet starts on mdx
        if (this.pendingMlPort) {
          const port = this.pendingMlPort;
          this.pendingMlPort = null;
          this.setMlPort(port);
        }
        this.route();
      })
      .catch((e: unknown) => this.failSeparation(e));
  }

  private failSeparation(e: unknown): void {
    this.sepError = e instanceof Error ? e.message : String(e);
    console.warn('[All Mixer!] separation unavailable, playing the original mix:', e);
    this.route(); // fades back to `direct` if we were separating
    this.onStateChange();
  }

  private onWorkletMessage(msg: FromWorklet): void {
    if (msg.type === 'audible') {
      // The sound leaves the speakers one device latency after the worklet outputs it.
      const cb = this.audibleCb;
      this.audibleCb = null;
      if (cb) this.audibleTimer = setTimeout(cb, this.latency.deviceMs + (PITCH_LATENCY_SAMPLES / (this.ctx?.sampleRate ?? ML_SAMPLE_RATE)) * 1000);
      return;
    }
    this.probe?.trace('engine', { engine: msg.engine, reason: msg.reason, at: msg.at });
    this.engine = msg.engine;
    this.engineReason = msg.reason;
    // `at` is the input sample's context time; it is heard one processing delay later.
    this.emitLatency(this.ctx ? msg.at + this.latency.processingSamples / this.ctx.sampleRate : undefined);
    this.onStateChange();
  }

  private post(msg: ToWorklet): void {
    this.sep?.port.postMessage(msg);
  }

  private emitLatency(ctxTime?: number): void {
    const info = this.latency;
    this.lastDeviceMs = info.deviceMs;
    const at = ctxTime === undefined || !this.ctx ? performance.now() : toPerformanceTime(this.ctx, ctxTime, info.deviceMs);
    for (const cb of this.listeners) cb(info, at);
  }

  private checkDeviceLatency(): void {
    if (Math.abs(this.deviceLatencyMs - this.lastDeviceMs) >= DEVICE_STEP_MS) this.emitLatency();
  }

  private connectIfReady(): void {
    const { ctx, direct, video } = this;
    if (!ctx || !direct) return;
    if (ctx.state !== 'running') {
      void ctx.resume().catch(() => {});
      this.listenForGesture();
      return;
    }
    this.stopListeningForGesture();
    if (!video || this.sources.has(video)) return;
    if (isOpaqueMedia(video)) {
      this.fail(ERR_CROSS_ORIGIN);
      return;
    }
    try {
      const source = ctx.createMediaElementSource(video);
      source.connect(direct);
      if (this.sep) source.connect(this.sep);
      this.sources.set(video, source);
      this.probe?.attachAudio(ctx, source, () => this.latency);
      video.setAttribute(OWNER_ATTR, this.instanceId);
      this.captureVolume(video);
      this.lastError = undefined;
    } catch (e) {
      // An element feeds at most one MediaElementSource, for its whole life: someone else got there first.
      console.warn('[All Mixer!] audio error:', e);
      const owner = video.getAttribute(OWNER_ATTR);
      this.fail(owner && owner !== this.instanceId ? ERR_OTHER_COPY : ERR_OTHER_OWNER);
    }
    this.onStateChange();
  }

  /** Ask the MAIN-world hook to take over the element's volume / muted; it answers with the seeded values. */
  private captureVolume(video: HTMLMediaElement): void {
    video.addEventListener(VOLUME_EVENT, this.onVolume);
    video.setAttribute(CAPTURE_ATTR, '1');
    video.dispatchEvent(new Event(CAPTURE_EVENT, { bubbles: true }));
  }

  /** Give the element its own volume back (the hook restores the virtual values onto it). */
  private releaseVolume(video: HTMLMediaElement): void {
    video.removeEventListener(VOLUME_EVENT, this.onVolume);
    if (!video.hasAttribute(CAPTURE_ATTR)) return;
    video.removeAttribute(CAPTURE_ATTR);
    video.dispatchEvent(new Event(CAPTURE_EVENT, { bubbles: true }));
  }

  private listenForGesture(): void {
    if (this.removeGestureListeners) return;
    const resume = () => {
      void this.ctx?.resume().then(() => this.connectIfReady(), () => {});
    };
    const opts = { capture: true, passive: true } as const;
    const events = ['pointerdown', 'keydown'] as const;
    for (const e of events) window.addEventListener(e, resume, opts);
    this.video?.addEventListener('play', resume);
    const video = this.video;
    this.removeGestureListeners = () => {
      for (const e of events) window.removeEventListener(e, resume, opts);
      video?.removeEventListener('play', resume);
    };
  }

  private stopListeningForGesture(): void {
    this.removeGestureListeners?.();
    this.removeGestureListeners = null;
  }

  private fail(e: unknown): void {
    this.lastError = e instanceof Error ? e.message : String(e);
    if (typeof e !== 'string') console.warn('[All Mixer!] audio error:', e);
    this.onStateChange();
  }
}
