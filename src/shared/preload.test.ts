import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, normalizeSettings } from './settings';
import { PRELOAD_MAX_BYTES, preloadBytes, preloadSignature } from './preload';

describe('preload', () => {
  it('the preload switch is a boolean that defaults to Live', () => {
    expect(DEFAULT_SETTINGS.preload).toBe(false);
    expect(normalizeSettings({ preload: true }).preload).toBe(true);
    expect(normalizeSettings({ preload: 'yes' }).preload).toBe(false);
  });
  it('memory: a stereo Float32 buffer per stem', () => {
    expect(preloadBytes(DEFAULT_SETTINGS, 240)).toBe(2 * 240 * 44100 * 8); // vocals + instrumental, 4 min = 170 MB
    expect(preloadBytes({ ...DEFAULT_SETTINGS, mlModel: 'sw' }, 240)).toBe(6 * 240 * 44100 * 8); // vocals, 4 parts, others
    expect(preloadBytes(DEFAULT_SETTINGS, 40 * 60)).toBeGreaterThan(PRELOAD_MAX_BYTES);
  });
  it('the signature changes with the model and the stems', () => {
    const a = preloadSignature(DEFAULT_SETTINGS);
    expect(preloadSignature({ ...DEFAULT_SETTINGS, mlDelayS: 9 } as typeof DEFAULT_SETTINGS)).toBe(a); // the delay limit is not part of the stems
    expect(preloadSignature({ ...DEFAULT_SETTINGS, splitInstrumental: true })).not.toBe(a);
    expect(preloadSignature({ ...DEFAULT_SETTINGS, mlModel: 'deux' })).not.toBe(a);
  });
});

describe('preloadSignature and the Session memory mode', () => {
  const sig = (mlModel: string, segmemMode: string) => preloadSignature({ ...DEFAULT_SETTINGS, mlModel, segmemMode } as typeof DEFAULT_SETTINGS);
  it('Auto and Always on share one signature, Always off has its own, on memory models only', () => {
    expect(sig('duality', 'on')).toBe(sig('duality', 'auto'));
    expect(sig('duality', 'off')).not.toBe(sig('duality', 'auto'));
    expect(sig('deux', 'off')).not.toBe(sig('deux', 'on'));
    expect(sig('mdx', 'off')).toBe(sig('mdx', 'auto'));
  });
  it('keeps the old signature for Auto and Always on', () => {
    expect(sig('duality', 'auto')).toBe(preloadSignature({ ...DEFAULT_SETTINGS, mlModel: 'duality' } as typeof DEFAULT_SETTINGS).replace(/:nomem$/, ''));
    expect(sig('duality', 'auto')).not.toMatch(/nomem/);
  });
});
