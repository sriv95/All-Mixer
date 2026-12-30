// Which device separates: the GPU (WebGPU), or the CPU when this machine has no usable GPU. The ML worker, the popup and the
// content script all decide with these functions, so they cannot disagree.
import type { GpuPreference, MlDevice, MlModel } from '../worklet/protocol';

type Adapter = { isFallbackAdapter?: boolean };
export type AdapterSource = { requestAdapter(o?: { powerPreference: 'high-performance' | 'low-power' }): Promise<Adapter | null> };

/** A GPU without shader-f16 or a slow one is usable; no adapter or a software (fallback) one is not. */
export const usableAdapter = (a: Adapter | null | undefined): boolean => !!a && !a.isFallbackAdapter;

/** 'cpu' only when no GPU preference gives a usable adapter (no WebGPU, no adapter, or only a fallback one). */
export async function detectDevice(gpu: AdapterSource | undefined = (navigator as Navigator & { gpu?: AdapterSource }).gpu): Promise<MlDevice> {
  for (const powerPreference of [undefined, 'high-performance', 'low-power'] as const satisfies readonly (GpuPreference | undefined)[]) {
    try {
      if (usableAdapter(await gpu?.requestAdapter(powerPreference && { powerPreference }))) return 'gpu';
    } catch {
      // no adapter for this preference
    }
  }
  return 'cpu';
}

export const CPU_MAX_THREADS = 4;

/** wasm threads for the CPU: up to 4 (8 was slower), fewer on fewer cores, 1 when threads cannot be used (no SharedArrayBuffer). */
export const cpuThreads = (cores: number | undefined, shared: boolean = typeof SharedArrayBuffer !== 'undefined'): number =>
  shared ? Math.max(1, Math.min(CPU_MAX_THREADS, cores || 1)) : 1;

type ModelChoice = { mlModel: MlModel; splitInstrumental: boolean; splitGuitar: boolean };

/** What actually runs: on the CPU the Fast (Default) model without splits. Derived at use, never stored, so the choice returns with a GPU. */
export const effectiveAudio = <T extends ModelChoice>(a: T, device: MlDevice): T =>
  device === 'cpu' ? { ...a, mlModel: 'mdx', splitInstrumental: false, splitGuitar: false } : a;
