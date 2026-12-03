// Streaming Mel-Band RoFormer (fp16 core, scripts/export-roformer.py) around a model call. No ORT or DOM here, so
// Node can test it with a fake model. The graph holds only the transformer stack: the STFT, the gather of the
// mel-band bins, the mask scatter-add and the iSTFT are done here, as in MelBandRoformer.forward
// (torch.stft n_fft 2048 / hop 441 / periodic Hann / centre reflect padding, torch.istft). The all-stems model (BS-RoFormer SW)
// uses the same code with hop 512, one band per bin and six stems: the graph returns the masks of all of them, and `synthesize`
// turns one stem at a time into audio.
//
// Block b in = input [b·H, (b + 1)·H), H = geometry.block. The chunk is the K samples before it plus the block
// (K = chunk − H; the default geometry is 111 hops → 112 frames, K = 9271). The vocal block it completes is input
// [b·H − R, (b + 1)·H − R), R = geometry.overlap: the first R samples cross-fade with the tail of the previous chunk
// (its last R samples), and the first K − R samples of the chunk (439 to 879) are context only. Delay before
// inference: H + R. The geometry (src/ml/rof-plan.ts) is chosen at run time from the speed of the GPU.
import { FFT } from './fft.js';
import { makeGeometry, type RofGeometry } from './rof-plan';
import { ML_QUANTUM } from '../worklet/protocol';
import { profAdd, profFlush, profNow, profOn } from './prof';

const N_FFT = 2048;
const BINS = N_FFT / 2 + 1;
const FS = 2 * BINS; // (bin, channel) interleaved
const PAD = N_FFT / 2;

/** public/ml/roformer-meta.json */
export interface RoformerMeta {
  nFft: number;
  hop: number;
  /** Per model input value: index into the interleaved (bin·2 + channel) axis. */
  sel: number[];
  /** Mel bands covering each bin. */
  bands: number[];
  /** Multi-stem model: the stem names in the order of the masks in a row of the graph output (a row = `stems.length` masks of the input size). Absent = one stem. */
  stems?: string[];
}

/** The 2 s geometry (39680-sample block, 0.2 s overlap, 112 frames) that GEOMETRY.roformer / .deux start with. */
export const DEFAULT_ROF_GEOMETRY: RofGeometry = makeGeometry(39680, 8832, 39040);

/** The all-stems model's (hop 512) counterpart of the geometry above: 112 frames, the length its speed is measured at. */
export const SW_BASE_GEOMETRY: RofGeometry = makeGeometry(47488, 8832, 39040, 0, 512);

/** Model call: reads `x` ([1, frames, sel.length · 2]), returns the masks, same layout. */
export type RoformerModelFn = (x: Float32Array) => Promise<Float32Array> | Float32Array;

export class RoformerStream {
  /** Model input, owned by the stream and refreshed in place. */
  readonly x: Float32Array;
  readonly frames: number;

  private readonly C: number; // chunk
  private readonly H: number; // block
  private readonly R: number; // overlap
  private readonly hop: number;
  /** Stems in the graph output (masks per row). */
  readonly stems: number;
  private readonly K: number; // history = chunk − block
  private readonly E: number; // context-only prefix of the emitted region

  private readonly sel: Int32Array;
  private readonly invBands: Float32Array;
  private readonly fin: number;
  private readonly fft = new FFT(N_FFT);
  private readonly win = new Float64Array(N_FFT);
  /** win / N_FFT (a power of two: (x·w)/N is exactly x·(w/N)). */
  private readonly winN = new Float64Array(N_FFT);
  private readonly re = new Float64Array(N_FFT);
  private readonly im = new Float64Array(N_FFT);
  /** Chunk, [L: C][R: C]. */
  private readonly chunk: Float32Array;
  /** Spectra of the chunk, [ch][t][bin]. */
  private readonly specRe: Float32Array;
  private readonly specIm: Float32Array;
  /** Mask sums per (bin·2 + channel) of the frame being synthesized. */
  private readonly accRe: Float32Array;
  private readonly accIm: Float32Array;
  /** Frames whose model input is exactly zero (the zero history of a stream's first block): their output is silence whatever the model says. */
  private readonly silent: Uint8Array;
  /** iSTFT overlap-add, [L: padded][R: padded]. */
  private readonly ola: Float64Array;
  private readonly padded: number;
  /** 1 / Σw² per padded sample. */
  private readonly norm: Float64Array;
  /** Cross-fade ramp (rises over R) and the last R output samples of the previous chunk of every stem, [stem][L: R][R: R]. */
  private readonly ramp: Float32Array;
  private readonly tail: Float32Array;

  constructor(meta: RoformerMeta, g: RofGeometry = DEFAULT_ROF_GEOMETRY) {
    if (meta.nFft !== N_FFT || meta.hop !== g.hop) throw new Error('roformer meta does not match the stream geometry');
    if (g.chunk !== (g.frames - 1) * g.hop || g.block % ML_QUANTUM || g.overlap % ML_QUANTUM || g.overlap > g.block || g.chunk - g.block < g.overlap) {
      throw new Error('bad roformer geometry');
    }
    const { frames: F, chunk: C } = g;
    this.frames = F;
    this.hop = g.hop;
    this.stems = meta.stems?.length ?? 1;
    this.C = C;
    this.H = g.block;
    this.R = g.overlap;
    this.K = C - g.block;
    this.E = this.K - g.overlap;
    this.padded = C + N_FFT;
    this.chunk = new Float32Array(2 * C);
    this.specRe = new Float32Array(2 * F * BINS);
    this.specIm = new Float32Array(2 * F * BINS);
    this.accRe = new Float32Array(FS);
    this.accIm = new Float32Array(FS);
    this.silent = new Uint8Array(F);
    this.ramp = new Float32Array(g.overlap);
    this.tail = new Float32Array(2 * g.overlap * this.stems);
    this.sel = Int32Array.from(meta.sel);
    this.fin = this.sel.length * 2;
    this.x = new Float32Array(F * this.fin);
    this.invBands = Float32Array.from(meta.bands, (b) => 1 / Math.max(b, 1e-8));
    this.ola = new Float64Array(2 * this.padded);
    for (let i = 0; i < N_FFT; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT);
    for (let i = 0; i < N_FFT; i++) this.winN[i] = this.win[i] / N_FFT;
    const env = new Float64Array(this.padded);
    for (let t = 0; t < F; t++) for (let n = 0; n < N_FFT; n++) env[t * g.hop + n] += this.win[n] * this.win[n];
    this.norm = env.map((e) => (e > 1e-11 ? 1 / e : 1));
    for (let i = 0; i < g.overlap; i++) this.ramp[i] = 0.5 - 0.5 * Math.cos((Math.PI * (i + 0.5)) / g.overlap);
  }

  reset(): void {
    this.chunk.fill(0);
    this.tail.fill(0);
  }

  /** Block b in (`inL`/`inR`: `block` samples): slide the chunk, STFT its frames, gather the model input into `x`. */
  analyze(inL: Float32Array, inR: Float32Array): void {
    const { chunk, win, re, im, fft, specRe, specIm, x, sel, fin, C, H, K, hop } = this;
    const F = this.frames;
    const p0 = profNow();
    chunk.copyWithin(0, H, C);
    chunk.copyWithin(C, C + H, 2 * C);
    chunk.set(inL.subarray(0, H), K);
    chunk.set(inR.subarray(0, H), C + K);
    const p1 = profNow();
    profAdd('prep', p1 - p0);
    let tFft = 0;
    for (let t = 0; t < F; t++) {
      const s0 = t * hop - PAD;
      if (s0 >= 0 && s0 + N_FFT <= C) {
        for (let n = 0; n < N_FFT; n++) {
          const w = win[n];
          re[n] = chunk[s0 + n] * w;
          im[n] = chunk[C + s0 + n] * w;
        }
      } else {
        for (let n = 0; n < N_FFT; n++) {
          let s = s0 + n; // reflect padding, torch centre=True
          if (s < 0) s = -s;
          else if (s >= C) s = 2 * (C - 1) - s;
          re[n] = chunk[s] * win[n];
          im[n] = chunk[C + s] * win[n];
        }
      }
      const f0 = profNow();
      fft.transform(re, im);
      tFft += profNow() - f0;
      for (let k = 0; k < BINS; k++) {
        const nk = (N_FFT - k) & (N_FFT - 1);
        // two real signals in one complex FFT
        const o = t * BINS + k;
        specRe[o] = 0.5 * (re[k] + re[nk]);
        specIm[o] = 0.5 * (im[k] - im[nk]);
        specRe[F * BINS + o] = 0.5 * (im[k] + im[nk]);
        specIm[F * BINS + o] = -0.5 * (re[k] - re[nk]);
      }
      const row = t * fin;
      let zero = 1;
      for (let j = 0; j < sel.length; j++) {
        const fs = sel[j];
        const o = (fs & 1) * F * BINS + t * BINS + (fs >> 1);
        x[row + 2 * j] = specRe[o];
        x[row + 2 * j + 1] = specIm[o];
        if (specRe[o] !== 0 || specIm[o] !== 0) zero = 0;
      }
      this.silent[t] = zero;
    }
    if (profOn()) {
      profAdd('stft_fft', tFft);
      profAdd('stft_pack', profNow() - p1 - tFft); // windowing, spectrum unpack, gather into x
    }
  }

  /**
   * Masks `m` for the chunk `analyze` just built → the vocal block for input [b·H − R, (b + 1)·H − R),
   * written to outL/outR (`block` samples each). With several stems, `stem` picks the one to make (call it once per stem and chunk).
   */
  synthesize(m: Float32Array, outL: Float32Array, outR: Float32Array, stem = 0): void {
    const { sel, fin, accRe, accIm, invBands, specRe, specIm, re, im, winN, fft, ola, norm, padded, ramp, H, R, E, hop, stems } = this;
    const tail = stems === 1 ? this.tail : this.tail.subarray(stem * 2 * R, (stem + 1) * 2 * R);
    const F = this.frames;
    // per frame: masks of the bands that overlap a bin, summed, averaged; Y = X · mask; inverse FFT; overlap-add
    const q0 = profNow();
    let tIfft = 0;
    ola.fill(0);
    const P = F * BINS;
    for (let t = 0; t < F; t++) {
      if (this.silent[t]) continue; // exact silence in: Y = X · mask = 0; an fp16 graph can answer NaN there and NaN · 0 would poison the block
      accRe.fill(0);
      accIm.fill(0);
      const row = (t * stems + stem) * fin;
      for (let j = 0; j < sel.length; j++) {
        accRe[sel[j]] += m[row + 2 * j];
        accIm[sel[j]] += m[row + 2 * j + 1];
      }
      for (let k = 0; k < BINS; k++) {
        // Y = X · mask per channel; Z = Y_L + i·Y_R packs both channels into one inverse FFT
        const w = invBands[k];
        const aL = 2 * k, aR = aL + 1;
        const mLr = accRe[aL] * w, mLi = accIm[aL] * w, mRr = accRe[aR] * w, mRi = accIm[aR] * w;
        const oL = t * BINS + k, oR = P + oL;
        const yLr = specRe[oL] * mLr - specIm[oL] * mLi, yLi = specRe[oL] * mLi + specIm[oL] * mLr;
        const yRr = specRe[oR] * mRr - specIm[oR] * mRi, yRi = specRe[oR] * mRi + specIm[oR] * mRr;
        if (k === 0 || k === BINS - 1) {
          // DC and Nyquist are real (irfft drops their imaginary part)
          re[k] = yLr;
          im[k] = yRr;
        } else {
          re[k] = yLr - yRi;
          im[k] = yLi + yRr;
          re[N_FFT - k] = yLr + yRi;
          im[N_FFT - k] = yRr - yLi;
        }
      }
      const i0 = profNow();
      fft.transform(re, im, true);
      tIfft += profNow() - i0;
      const s = t * hop;
      for (let n = 0; n < N_FFT; n++) {
        const w = winN[n];
        ola[s + n] += re[n] * w;
        ola[padded + s + n] += im[n] * w;
      }
    }
    const q2 = profNow();
    if (profOn()) {
      profAdd('istft_fft', tIfft);
      profAdd('mask_apply_ola', q2 - q0 - tIfft); // mask sum, Y = X * mask, pack, overlap-add
    }
    for (let i = 0; i < H; i++) {
      const a = PAD + E + i;
      const l = ola[a] * norm[a], r = ola[padded + a] * norm[a];
      if (i < R) {
        outL[i] = tail[i] * (1 - ramp[i]) + l * ramp[i];
        outR[i] = tail[R + i] * (1 - ramp[i]) + r * ramp[i];
      } else {
        outL[i] = l;
        outR[i] = r;
      }
    }
    for (let i = 0; i < R; i++) {
      const a = PAD + E + H + i;
      tail[i] = ola[a] * norm[a];
      tail[R + i] = ola[padded + a] * norm[a];
    }
    profAdd('crossfade', profNow() - q2);
  }

  /** analyze + model + synthesize. */
  async process(inL: Float32Array, inR: Float32Array, model: RoformerModelFn, outL: Float32Array, outR: Float32Array): Promise<void> {
    const t0 = profNow();
    this.analyze(inL, inR);
    const t1 = profNow();
    const m = await model(this.x);
    const t2 = profNow();
    this.synthesize(m, outL, outR);
    if (profOn()) {
      profAdd('model_total', t2 - t1); // everything the model callback does, awaits included
      profAdd('step', profNow() - t0);
      profFlush();
    }
  }

  /** analyze + model + synthesize for several stems: `outs[stem]` = [L, R] to fill, or undefined for a stem that is not needed. */
  async processStems(inL: Float32Array, inR: Float32Array, model: RoformerModelFn, outs: ReadonlyArray<readonly [Float32Array, Float32Array] | undefined>): Promise<void> {
    this.analyze(inL, inR);
    const m = await model(this.x);
    for (let k = 0; k < this.stems; k++) {
      const o = outs[k];
      if (o) this.synthesize(m, o[0], o[1], k);
    }
  }
}
