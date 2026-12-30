import { describe, expect, it } from 'vitest';
import { cpuThreads, detectDevice, effectiveAudio, type AdapterSource } from './device';

const gpu = (f: (pref?: string) => { isFallbackAdapter?: boolean } | null): AdapterSource => ({ requestAdapter: async (o) => f(o?.powerPreference) });

describe('detectDevice', () => {
  it('uses the CPU without WebGPU, an adapter, or with only a fallback adapter', async () => {
    expect(await detectDevice(undefined)).toBe('cpu');
    expect(await detectDevice(gpu(() => null))).toBe('cpu');
    expect(await detectDevice(gpu(() => ({ isFallbackAdapter: true })))).toBe('cpu');
    expect(await detectDevice({ requestAdapter: () => Promise.reject(new Error('x')) })).toBe('cpu');
  });
  it('keeps the GPU when any preference has a real adapter, fp16 or not', async () => {
    expect(await detectDevice(gpu(() => ({})))).toBe('gpu');
    expect(await detectDevice(gpu((p) => (p === 'low-power' ? {} : null)))).toBe('gpu');
  });
});

describe('cpuThreads', () => {
  it('is up to 4, fewer on fewer cores, and 1 when threads cannot be used', () => {
    expect([cpuThreads(16, true), cpuThreads(2, true), cpuThreads(undefined, true), cpuThreads(16, false)]).toEqual([4, 2, 1, 1]);
  });
});

describe('effectiveAudio', () => {
  const stored = { mlModel: 'sw' as const, splitInstrumental: true, splitGuitar: true, vocalPct: 20 };
  it('is Fast without splits on the CPU and leaves the stored choice alone', () => {
    expect(effectiveAudio(stored, 'cpu')).toEqual({ mlModel: 'mdx', splitInstrumental: false, splitGuitar: false, vocalPct: 20 });
    expect(stored.mlModel).toBe('sw');
  });
  it('is the stored choice on the GPU', () => expect(effectiveAudio(stored, 'gpu')).toBe(stored));
});
