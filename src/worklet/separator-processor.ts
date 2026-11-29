// AudioWorklet: vocal / instrumental separation with per-stem gain.
//   out = (1 − b)·(vocalGain · vocal + instrumentalGain · (drumsGain · drums + guitarGain · guitar + bassGain · bass + pianoGain · piano + othersGain · (instrumental − drums − guitar − bass − piano))) + b·(vocal + instrumental)
// with b the core's bypass weight (1 = original mix). A part the engine does not have (the drum / guitar stage off; bass and piano only with the all-stems model) is 0, and othersGain scales the rest.
// The separation (ML engine, or the bypass path that plays the original mix) lives in SeparatorCore; vocal + instrumental = input delayed
// by the engine's latency, so 100 % / 100 % is the original.
// The vocal term and the instrumental term (each with its share of the bypass weight) then go through their own pitch shifter
// (pitch-shifter.ts) and are added, so each stem has its own pitch; on the original mix the whole mix is the instrumental term.
// process() allocates nothing; every buffer is created in the constructor.
import { QUANTUM, SeparatorCore } from './core';
import { PitchShifter } from './pitch-shifter';
import { PARAM_BACKING, PARAM_BASS, PARAM_DRUMS, PARAM_GUITAR, PARAM_INSTRUMENTAL, PARAM_PIANO, PARAM_INSTRUMENTAL_PITCH, PARAM_OTHERS, PARAM_VOCAL, PARAM_VOCAL_PITCH, SEPARATOR_PROCESSOR, type FromWorklet, type ToWorklet } from './protocol';

// AudioWorkletGlobalScope is not in TypeScript's DOM lib.
declare const sampleRate: number;
declare const currentTime: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor): void;

class SeparatorProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: PARAM_VOCAL, defaultValue: 1, minValue: 0, maxValue: 6, automationRate: 'k-rate' },
      { name: PARAM_BACKING, defaultValue: 1, minValue: 0, maxValue: 6, automationRate: 'k-rate' },
      { name: PARAM_INSTRUMENTAL, defaultValue: 1, minValue: 0, maxValue: 6, automationRate: 'k-rate' },
      { name: PARAM_DRUMS, defaultValue: 1, minValue: 0, maxValue: 6, automationRate: 'k-rate' },
      { name: PARAM_OTHERS, defaultValue: 1, minValue: 0, maxValue: 6, automationRate: 'k-rate' },
      { name: PARAM_GUITAR, defaultValue: 1, minValue: 0, maxValue: 6, automationRate: 'k-rate' },
      { name: PARAM_BASS, defaultValue: 1, minValue: 0, maxValue: 6, automationRate: 'k-rate' },
      { name: PARAM_PIANO, defaultValue: 1, minValue: 0, maxValue: 6, automationRate: 'k-rate' },
      { name: PARAM_VOCAL_PITCH, defaultValue: 0, minValue: -12, maxValue: 12, automationRate: 'k-rate' },
      { name: PARAM_INSTRUMENTAL_PITCH, defaultValue: 0, minValue: -12, maxValue: 12, automationRate: 'k-rate' },
    ];
  }

  private readonly core = new SeparatorCore(sampleRate, (m: FromWorklet) => this.port.postMessage(m));
  private readonly zero = new Float32Array(QUANTUM);
  private readonly vL = new Float32Array(QUANTUM);
  private readonly vR = new Float32Array(QUANTUM);
  private readonly iL = new Float32Array(QUANTUM);
  private readonly iR = new Float32Array(QUANTUM);
  /** L, R of each part of the instrumental, in PARTS order (drums, guitar, bass, piano). */
  private readonly parts = Array.from({ length: 10 }, () => new Float32Array(QUANTUM));
  private readonly bw = new Float32Array(QUANTUM);
  // The vocal term and the instrumental term, before the pitch shifters.
  private readonly tvL = new Float32Array(QUANTUM);
  private readonly tvR = new Float32Array(QUANTUM);
  private readonly tiL = new Float32Array(QUANTUM);
  private readonly tiR = new Float32Array(QUANTUM);
  private readonly vocalPitch = new PitchShifter();
  private readonly instrumentalPitch = new PitchShifter();
  private active = false;
  // Gains applied at the end of the previous quantum; each quantum ramps linearly from these.
  private vg = 1;
  private kg = 1;
  private ig = 1;
  private dg = 1;
  private og = 1;
  private gg = 1;
  private ag = 1;
  private pg = 1;

  constructor() {
    super();
    this.port.onmessage = (e: MessageEvent<ToWorklet>) => {
      const msg = e.data;
      if (msg.type === 'active') {
        if (msg.on && !this.active) {
          this.vocalPitch.reset();
          this.instrumentalPitch.reset();
          this.core.setActive(true, msg.engine, msg.reason);
        } else if (!msg.on) this.core.setActive(false);
        this.active = msg.on;
      } else if (msg.type === 'flush') {
        this.core.flush();
      } else if (msg.type === 'expect-audio') {
        this.core.expectAudio();
      } else if (msg.type === 'hold') {
        this.core.setHeld(true);
      } else if (msg.type === 'release') {
        this.core.setHeld(false);
      } else if (msg.type === 'ml-port') {
        this.core.setPort(msg.port);
      } else if (msg.type === 'engine') {
        this.core.requestEngine(msg.engine, msg.reason);
      } else if (msg.type === 'model') {
        this.core.setModel(msg.model);
      } else if (msg.type === 'geometry') {
        this.core.setGeometry(msg.geometry);
      }
    };
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean {
    const out = outputs[0];
    const oL = out[0];
    const oR = out.length > 1 ? out[1] : oL;
    if (!this.active) {
      oL.fill(0);
      oR.fill(0);
      return true;
    }
    const inp = inputs[0];
    const inL = inp.length > 0 ? inp[0] : this.zero;
    const inR = inp.length > 1 ? inp[1] : inL;
    const len = oL.length;
    if (len !== QUANTUM) {
      // SeparatorCore is built for 128-frame quanta; another render size is not supported.
      oL.fill(0);
      oR.fill(0);
      return true;
    }
    const { vL, vR, iL, iR, parts, bw, tvL, tvR, tiL, tiR } = this;
    const [dL, dR, gL, gR, aL, aR, pL, pR, kL, kR] = parts;
    const backing = this.core.hasBacking;
    this.core.process(inL, inR, vL, vR, iL, iR, bw, currentTime, parts);

    // Per-sample ramp from last quantum's gains so k-rate steps do not zipper. The drums are a part of the
    // instrumental: the instrumental gain scales all, the drums / guitar / others gains split it.
    const vg1 = parameters[PARAM_VOCAL][0];
    const kg1 = parameters[PARAM_BACKING][0];
    const ig1 = parameters[PARAM_INSTRUMENTAL][0];
    const dg1 = parameters[PARAM_DRUMS][0];
    const og1 = parameters[PARAM_OTHERS][0];
    const gg1 = parameters[PARAM_GUITAR][0];
    const ag1 = parameters[PARAM_BASS][0];
    const pg1 = parameters[PARAM_PIANO][0];
    const { vg: vg0, kg: kg0, ig: ig0, dg: dg0, og: og0, gg: gg0, ag: ag0, pg: pg0 } = this;
    for (let i = 0; i < len; i++) {
      const k = (i + 1) / len;
      const v = vg0 + (vg1 - vg0) * k;
      const kk = kg0 + (kg1 - kg0) * k;
      const g = ig0 + (ig1 - ig0) * k;
      const d = dg0 + (dg1 - dg0) * k;
      const o = og0 + (og1 - og0) * k;
      const u = gg0 + (gg1 - gg0) * k;
      const a = ag0 + (ag1 - ag0) * k;
      const n = pg0 + (pg1 - pg0) * k;
      const b = bw[i];
      if (backing) {
        // lead = vocals - backing; the backing singers have their own gain.
        tvL[i] = (1 - b) * (v * (vL[i] - kL[i]) + kk * kL[i]) + b * vL[i];
        tvR[i] = (1 - b) * (v * (vR[i] - kR[i]) + kk * kR[i]) + b * vR[i];
      } else {
        tvL[i] = ((1 - b) * v + b) * vL[i];
        tvR[i] = ((1 - b) * v + b) * vR[i];
      }
      tiL[i] = (1 - b) * g * (d * dL[i] + u * gL[i] + a * aL[i] + n * pL[i] + o * (iL[i] - dL[i] - gL[i] - aL[i] - pL[i])) + b * iL[i];
      tiR[i] = (1 - b) * g * (d * dR[i] + u * gR[i] + a * aR[i] + n * pR[i] + o * (iR[i] - dR[i] - gR[i] - aR[i] - pR[i])) + b * iR[i];
    }
    this.vocalPitch.process(tvL, tvR, oL, oR, len, parameters[PARAM_VOCAL_PITCH][0]);
    this.instrumentalPitch.process(tiL, tiR, tiL, tiR, len, parameters[PARAM_INSTRUMENTAL_PITCH][0]);
    for (let i = 0; i < len; i++) {
      oL[i] += tiL[i];
      oR[i] += tiR[i];
      // Last line of defence: Biquad / DynamicsCompressor nodes after this one keep a NaN forever.
      if (!Number.isFinite(oL[i])) oL[i] = 0;
      if (!Number.isFinite(oR[i])) oR[i] = 0;
    }
    this.vg = vg1;
    this.kg = kg1;
    this.ig = ig1;
    this.dg = dg1;
    this.og = og1;
    this.gg = gg1;
    this.ag = ag1;
    this.pg = pg1;
    return true;
  }
}

registerProcessor(SEPARATOR_PROCESSOR, SeparatorProcessor);
