// The "Session memory" setting (segment memory, src/ml/segmem.ts) and the models it applies to. Light on purpose (no ONNX, no worker code):
// the popup, the content script, the stem cache and the ML worker all import it.

/** Models with a memory file (the cached graph). The Default model (mdx) has none and ignores the setting. */
export const SEGMEM_MODELS: readonly string[] = ['duality', 'deux', 'sw'];
export const segmemModel = (model: string): boolean => SEGMEM_MODELS.includes(model);

/** auto: memory on while the GPU keeps up, else off. on: memory always, "too slow" when the GPU cannot. off: never. */
export type SegmemMode = 'auto' | 'on' | 'off';
export const SEGMEM_MODES: readonly SegmemMode[] = ['auto', 'on', 'off'];
export const DEFAULT_SEGMEM_MODE: SegmemMode = 'auto';

/** A stored or messaged value to a valid mode; anything else is 'auto'. */
export const normalizeSegmemMode = (v: unknown): SegmemMode => (SEGMEM_MODES.includes(v as SegmemMode) ? (v as SegmemMode) : DEFAULT_SEGMEM_MODE);

/** Whether the setting changes anything for this model. mdx: no. */
export const segmemModeMatters = (model: string): boolean => segmemModel(model);

/** The mode that counts for this model: the setting for a memory model, 'auto' for the others. Compare and key on this, so a mode change on mdx is no change. */
export const effectiveSegmemMode = (model: string, mode: unknown): SegmemMode => (segmemModeMatters(model) ? normalizeSegmemMode(mode) : DEFAULT_SEGMEM_MODE);
