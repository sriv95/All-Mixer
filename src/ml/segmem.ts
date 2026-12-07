// Segment-memory prototype (dev flag, Duality only): the cached RoFormer graph (spike/segmem/export_segmem.py, contract v2) takes the K/V cache
// of the previous step (`cache_k_0..n-1`, `cache_v_0..n-1`, float16 [bands, Lc, 512], pre-RoPE; n = 6 Duality, 12 deux and sw) and returns the one for the next
// (`cache_k_out_*`, `cache_v_out_*`, [bands, keep, 512]). The cache is one flat list, order k0.., v0...
// This holds that cache between steps and drops it on every reset. No ORT here: the session is behind `SegmemCall`, so Node can test it.

/** Graph input names of the cache for `layers` layers, cache-array order k0..k(n-1), v0..v(n-1). */
export const segmemInNames = (layers: number): string[] => ['k', 'v'].flatMap((t) => Array.from({ length: layers }, (_, i) => `cache_${t}_${i}`));
/** Graph output names of the new cache, same order as segmemInNames. */
export const segmemOutNames = (layers: number): string[] => ['k', 'v'].flatMap((t) => Array.from({ length: layers }, (_, i) => `cache_${t}_out_${i}`));
/** Most layers any memory file has (deux, sw): output locations are set before the session exists, so for all names up to this; absent outputs are ignored. */
export const SEGMEM_MAX_LAYERS = 12;
/** Layers of a memory file: the number of `cache_k_<i>` inputs. 0 = not a memory file. */
export const segmemLayers = (inputNames: readonly string[]): number => inputNames.filter((n) => /^cache_k_\d+$/.test(n)).length;
/** The graph's cap on cache + new frames (Lc + T). */
export const SEGMEM_MAX_FRAMES = 1100;
/** Dev flag, read on the ml.html page: localStorage['allMixer.segmem'] === '1' (same pattern as 'allMixer.avProbe'). */
export const SEGMEM_FLAG = 'allMixer.segmem';
/** Dev override of the cached frames: localStorage['allMixer.segmemKeep'] = '96' (runtime input of the graph, no new export). Absent or invalid = ceil(block / hop). */
export const SEGMEM_KEEP_FLAG = 'allMixer.segmemKeep';
/** Dev switch: localStorage['allMixer.segmem'] === '0' forces memory off on a memory file (the default is memory on, see segmem-ladder.ts). */
export const segmemForcedOff = (flag: string | null): boolean => flag === '0';
/** Dev switch (speed measurement): localStorage['allMixer.segmemEmpty'] = '1' runs every step with keep 0 and an empty cache (never fed forward). Default off. */
export const SEGMEM_EMPTY_FLAG = 'allMixer.segmemEmpty';
/** Dev switch (live test of a model the planner gate refuses): localStorage['allMixer.segmemForce'] = '1' skips the speed gates of a memory file (plan, memory-on warm-up); the runtime late-step switch-off stays. Default off. */
export const SEGMEM_FORCE_FLAG = 'allMixer.segmemForce';
export const segmemKeepOverride = (v: string | null): number | undefined => (v !== null && /^[1-9]\d*$/.test(v) ? Number(v) : undefined);

/** Models that can have a memory file: Duality, deux (Mel-Band) and sw (BS-RoFormer, 6 stems). A file is a memory file when it has input `cache_k_0`; its layer count, bands and width come from the session. */
export const SEGMEM_MODELS: readonly string[] = ['duality', 'deux', 'sw'];
export const segmemModel = (model: string): boolean => SEGMEM_MODELS.includes(model);
/** A memory file: the graph takes the K/V cache (detected from the session input names, any model). */
export const hasMemoryInputs = (inputNames: readonly string[]): boolean => inputNames.includes('cache_k_0');
/** Fallback cache bands per model when the metadata of `cache_k_0` has no fixed number: Duality and deux 60, sw 62. */
export const SEGMEM_BANDS: Readonly<Record<string, number>> = { duality: 60, deux: 60, sw: 62 };
export const SEGMEM_WIDTH = 512;
type InMeta = ReadonlyArray<{ name: string; isTensor: boolean; shape?: ReadonlyArray<number | string> }>;
export interface SegmemLayout {
  layers: number;
  inNames: string[];
  outNames: string[];
  /** Empty cache shape [bands, 0, width]. */
  emptyShape: number[];
  /** The `keep` input takes 1 or 2 elements ([n] or [n, end]); the shipped Duality file has a fixed [1]. */
  keep2: boolean;
}
/** Everything the worker needs to feed a memory file, from the session input names and `inputMetadata` (metadata may be missing: per-model fallback). */
export const segmemLayout = (model: string, inputNames: readonly string[], meta?: InMeta): SegmemLayout => {
  const layers = segmemLayers(inputNames);
  const s = meta?.find((m) => m.name === 'cache_k_0')?.shape;
  const fixed = (v: unknown): v is number => typeof v === 'number' && v > 0;
  const bands = s && s.length === 3 && fixed(s[0]) ? s[0] : (SEGMEM_BANDS[model] ?? 60);
  const width = s && s.length === 3 && fixed(s[2]) ? s[2] : SEGMEM_WIDTH;
  const k = meta?.find((m) => m.name === 'keep')?.shape;
  return { layers, inNames: segmemInNames(layers), outNames: segmemOutNames(layers), emptyShape: [bands, 0, width], keep2: !!k && k.length === 1 && k[0] !== 1 };
};
/** Feed for the `keep` input: [n] (first n frames), or [n, end] on a file that takes 2 elements: the n frames ending at frame `end`, so a keep below the block caches the LAST n frames. */
export const segmemKeepFeed = (keep: number, end: number, keep2: boolean): bigint[] => (keep2 ? [BigInt(keep), BigInt(end)] : [BigInt(keep)]);

/** The cached graph's URL when the flag is on and the model is Duality, else undefined (= today's path, no cache inputs). */
export const segmemUrl = (model: string, flag: string | null, url: string): string | undefined => (model === 'duality' && flag === '1' ? url : undefined);

/** Frames of a step kept as cache: ceil(block / hop), the next chunk starts `block` samples later. */
export const segmemKeep = (block: number, hop: number): number => Math.ceil(block / hop);

/** Anything that owns a GPU buffer to give back (an ORT gpu-buffer Tensor). */
export interface Disposable {
  dispose(): void;
}

/** One graph run: `cache` is null on the first step (Lc = 0). Returns the masks and the new cache (the caller owns it). */
export type SegmemCall<T extends Disposable> = (x: Float32Array, keep: number, cache: readonly T[] | null, end: number) => Promise<{ masks: Float32Array; cache: T[] }>;

export class SegmemState<T extends Disposable> {
  private cache: T[] | null = null;
  readonly keep: number;
  /** First frame of the next chunk (= ceil(block / hop)): the cached frames are the `keep` ending here. */
  readonly end: number;
  private on: boolean;

  constructor(
    frames: number,
    block: number,
    hop: number,
    private readonly call: SegmemCall<T>,
    keep?: number,
    empty = false,
  ) {
    this.on = !empty;
    this.end = segmemKeep(block, hop);
    this.keep = keep ?? this.end;
    if (this.keep > frames) throw new Error(`segmem: keep ${this.keep} > frames ${frames}`);
    if (this.keep + frames > SEGMEM_MAX_FRAMES) throw new Error(`segmem: cache ${this.keep} + frames ${frames} > ${SEGMEM_MAX_FRAMES}`);
  }

  /** Whether a cache is held (false = the next step runs with Lc = 0). */
  get warm(): boolean {
    return this.cache !== null;
  }

  /** One step: the cache of the last step in, the new one kept, the old one disposed. */
  async step(x: Float32Array): Promise<Float32Array> {
    if (!this.on) {
      const r = await this.call(x, 0, null, this.end);
      r.cache.forEach((t) => t.dispose());
      return r.masks;
    }
    const { masks, cache } = await this.call(x, this.keep, this.cache, this.end);
    const old = this.cache;
    this.cache = cache;
    old?.forEach((t) => t.dispose());
    return masks;
  }

  /** Whether steps feed the cache forward (false = keep 0, empty cache, output as the shipped file). */
  get memory(): boolean {
    return this.on;
  }

  /** Memory off for the rest of this plan: cache dropped, every step keep 0. No way back on (a new plan makes a new state). */
  setMemoryOff(): void {
    this.on = false;
    this.reset();
  }

  /** Back to Lc = 0 and give the GPU buffers back. */
  reset(): void {
    const old = this.cache;
    this.cache = null;
    old?.forEach((t) => t.dispose());
  }
}
