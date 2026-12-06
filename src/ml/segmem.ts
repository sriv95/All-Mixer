// Segment-memory prototype (dev flag, Duality only): the cached RoFormer graph (spike/segmem/export_segmem.py, contract v2) takes the K/V cache
// of the previous step (`cache_k_0..5`, `cache_v_0..5`, float16 [60, Lc, 512], pre-RoPE) and returns the one for the next
// (`cache_k_out_0..5`, `cache_v_out_0..5`, [60, keep, 512]). The cache is one flat list of SEGMEM_TENSORS, order k0..k5, v0..v5.
// This holds that cache between steps and drops it on every reset. No ORT here: the session is behind `SegmemCall`, so Node can test it.

export const SEGMEM_LAYERS = 6;
/** Cache tensors per step: K and V of every layer. */
export const SEGMEM_TENSORS = 2 * SEGMEM_LAYERS;
/** Graph input names of the cache, in cache-array order. */
export const SEGMEM_IN: readonly string[] = ['k', 'v'].flatMap((t) => Array.from({ length: SEGMEM_LAYERS }, (_, i) => `cache_${t}_${i}`));
/** Graph output names of the new cache, same order as SEGMEM_IN. */
export const SEGMEM_OUT: readonly string[] = ['k', 'v'].flatMap((t) => Array.from({ length: SEGMEM_LAYERS }, (_, i) => `cache_${t}_out_${i}`));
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
export const segmemKeepOverride = (v: string | null): number | undefined => (v !== null && /^[1-9]\d*$/.test(v) ? Number(v) : undefined);

/** The cached graph's URL when the flag is on and the model is Duality, else undefined (= today's path, no cache inputs). */
export const segmemUrl = (model: string, flag: string | null, url: string): string | undefined => (model === 'duality' && flag === '1' ? url : undefined);

/** Frames of a step kept as cache: ceil(block / hop), the next chunk starts `block` samples later. */
export const segmemKeep = (block: number, hop: number): number => Math.ceil(block / hop);

/** Anything that owns a GPU buffer to give back (an ORT gpu-buffer Tensor). */
export interface Disposable {
  dispose(): void;
}

/** One graph run: `cache` is null on the first step (Lc = 0). Returns the masks and the new cache (the caller owns it). */
export type SegmemCall<T extends Disposable> = (x: Float32Array, keep: number, cache: readonly T[] | null) => Promise<{ masks: Float32Array; cache: T[] }>;

export class SegmemState<T extends Disposable> {
  private cache: T[] | null = null;
  readonly keep: number;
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
    this.keep = keep ?? segmemKeep(block, hop);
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
      const r = await this.call(x, 0, null);
      r.cache.forEach((t) => t.dispose());
      return r.masks;
    }
    const { masks, cache } = await this.call(x, this.keep, this.cache);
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
