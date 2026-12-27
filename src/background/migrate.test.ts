import { describe, expect, it } from 'vitest';
import type { ModelFiles } from '../shared/model-files';
import { endHqNotice, migrateModels } from './migrate';

function setup(names: string[], d: Record<string, unknown>) {
  const m = new Set(names);
  const files = { list: async () => [...m], remove: async (n: string) => void m.delete(n) } as unknown as ModelFiles;
  const area = {
    get: async (k: string) => (k in d ? { [k]: d[k] } : {}),
    set: async (o: Record<string, unknown>) => void Object.assign(d, o),
    remove: async (k: string) => void delete d[k],
  };
  return { m, files, area };
}
const chunks = ['v1-roformer.onnx.0000', 'v1-roformer-meta.json.0000', 'v1-deux.onnx.0000', 'v2-sw.onnx.0001', 'v1-kim2.onnx.0000', 'v1-kara2.onnx.0000', 'v1-kara2-meta.json.0000', 'v1-drums.onnx.0000', 'stray.txt'];

describe('migrateModels', () => {
  it('prunes chunks of removed models only and drops their speeds and records', async () => {
    const d: Record<string, unknown> = { 'modelRemote.roformer': {}, mlSpeeds: { 'roformer|1|0.3|gpu': { baseMs: 1, at: 1 }, 'deux|1|0.3|gpu': { baseMs: 1, at: 1 } } };
    const s = setup(chunks, d);
    await migrateModels(s.area, s.files);
    expect([...s.m].sort()).toEqual(['stray.txt', 'v1-deux.onnx.0000', 'v1-drums.onnx.0000', 'v2-sw.onnx.0001']);
    expect(Object.keys(d.mlSpeeds as object)).toEqual(['deux|1|0.3|gpu']);
    expect(d['modelRemote.roformer']).toBeUndefined();
  });
  it('forgets the records, speeds and chunks of kara2, kim2 and roformer, and keeps the other models', async () => {
    const d: Record<string, unknown> = {
      'modelInstalled.kara2': { version: 1, files: {} },
      'modelInstalled.kim2': { version: 1, files: {} },
      'modelInstalled.roformer': { version: 1, files: {} },
      'modelRemote.kara2': { version: 1 },
      'modelProgress.kara2': { phase: 'error' },
      'modelInstalled.deux': { version: 1, files: {} },
      mlSpeeds: { 'kara2|1|0.3|gpu': { baseMs: 1, at: 1 }, 'kim2|1|0.3|gpu': { baseMs: 1, at: 1 } },
    };
    const s = setup(chunks, d);
    await migrateModels(s.area, s.files);
    expect(Object.keys(d).sort()).toEqual(['hqNotice', 'mlSpeeds', 'modelInstalled.deux']);
    expect(Object.keys(d.mlSpeeds as object)).toEqual([]);
    expect([...s.m].some((n) => /kara2|kim2|roformer/.test(n))).toBe(false);
  });
  it('does nothing the second time', async () => {
    const d: Record<string, unknown> = { 'modelInstalled.kara2': { version: 1, files: {} }, 'modelRemote.kim2': { version: 1 } };
    const s = setup(chunks, d);
    await migrateModels(s.area, s.files);
    const after = JSON.stringify([d, [...s.m]]);
    await migrateModels(s.area, s.files);
    expect(JSON.stringify([d, [...s.m]])).toBe(after);
  });
  it('keeps the legacy duality chunks and record (an upgrade removes them only after duality-mem is installed)', async () => {
    const d: Record<string, unknown> = { 'modelInstalled.duality': { version: 2, files: {} } };
    const s = setup(['v2-duality.onnx.0000', 'v2-duality-meta.json.0000', 'v3-duality-mem.onnx.0000', 'v3-duality-mem-meta.json.0000'], d);
    await migrateModels(s.area, s.files);
    expect([...s.m].sort()).toEqual(['v2-duality-meta.json.0000', 'v2-duality.onnx.0000', 'v3-duality-mem-meta.json.0000', 'v3-duality-mem.onnx.0000']);
    expect(d['modelInstalled.duality']).toBeDefined();
  });

  describe.each([['deux', 1], ['sw', 1]] as const)('legacy %s cleanup', (id, v) => {
    const legacy = [`v${v}-${id}.onnx.0000`, `v${v}-${id}-meta.json.0000`];
    const mem = [`v3-${id}-mem.onnx.0000`, `v3-${id}-mem-meta.json.0000`];
    it('keeps the legacy file until the memory file is installed, then removes it', async () => {
      const d: Record<string, unknown> = { [`modelInstalled.${id}`]: { version: v, files: {} } };
      const s = setup([...legacy, ...mem], d);
      await migrateModels(s.area, s.files);
      expect([...s.m].sort()).toEqual([...legacy, ...mem].sort());
      d[`modelInstalled.${id}-mem`] = { version: 3, files: {} };
      await migrateModels(s.area, s.files);
      expect([...s.m].sort()).toEqual([...mem].sort());
      expect(d[`modelInstalled.${id}`]).toBeUndefined();
    });
  });

  describe('legacy duality cleanup', () => {
    const legacy = ['v2-duality.onnx.0000', 'v2-duality-meta.json.0000'];
    const mem = ['v3-duality-mem.onnx.0000', 'v3-duality-mem-meta.json.0000'];
    it('removes legacy duality chunks and record once duality-mem is installed', async () => {
      const d: Record<string, unknown> = { 'modelInstalled.duality': { version: 2, files: {} }, 'modelInstalled.duality-mem': { version: 3, files: {} } };
      const s = setup([...legacy, ...mem], d);
      await migrateModels(s.area, s.files);
      expect([...s.m].sort()).toEqual([...mem].sort());
      expect(d['modelInstalled.duality']).toBeUndefined();
      expect(d['modelInstalled.duality-mem']).toBeDefined();
    });
    it('keeps legacy duality while duality-mem is only partial', async () => {
      const d: Record<string, unknown> = { 'modelInstalled.duality': { version: 2, files: {} }, 'modelProgress.duality-mem': { phase: 'downloading' } };
      const s = setup([...legacy, mem[0]], d);
      await migrateModels(s.area, s.files);
      expect([...s.m].sort()).toEqual([...legacy, mem[0]].sort());
      expect(d['modelInstalled.duality']).toBeDefined();
    });
  });
});

describe('High quality notice flag', () => {
  const kim2 = { 'modelInstalled.kim2': { version: 1, files: {} } };
  const tabs = (mlModel: string) => Promise.resolve({ 'tab:1': { mlModel }, 'tabhost:1': 'www.youtube.com' });

  it.each([
    ['downloaded', { ...kim2 }, tabs('deux')],
    ['run on this GPU', { mlSpeeds: { 'kim2|1|0.3|gpu': { baseMs: 1, at: 1 } } }, tabs('mdx')],
    ['selected in a tab', {}, tabs('kim2')],
  ])('turns on when Kim Vocal 2 was %s', async (_name, d: Record<string, unknown>, session) => {
    const s = setup([], d);
    await migrateModels(s.area, s.files, session);
    expect(d.hqNotice).toBe(true);
    await migrateModels(s.area, s.files); // a second run, evidence gone
    expect(d.hqNotice).toBe(true);
  });

  it('stays off on a fresh install and for someone who never had it', async () => {
    const d: Record<string, unknown> = { 'modelInstalled.deux': { version: 1, files: {} } };
    const s = setup([], d);
    await migrateModels(s.area, s.files, tabs('deux'));
    await migrateModels(s.area, s.files);
    expect(d.hqNotice).toBeUndefined();
  });

  it('never comes back after it was dismissed', async () => {
    const d: Record<string, unknown> = { ...kim2, hqNotice: false };
    const s = setup([], d);
    await migrateModels(s.area, s.files, tabs('kim2'));
    expect(d.hqNotice).toBe(false);
  });

  it('is set before anything is dropped, so a worker stopped partway keeps it', async () => {
    const d: Record<string, unknown> = { ...kim2 };
    const s = setup(['v1-kim2.onnx.0000'], d);
    s.files.remove = () => Promise.reject(new Error('stopped'));
    await expect(migrateModels(s.area, s.files)).rejects.toThrow('stopped');
    expect(d.hqNotice).toBe(true);
  });

  it.each(['duality', 'duality-mem'])('ends for good once %s is downloaded', async (id) => {
    const d: Record<string, unknown> = { hqNotice: true };
    const s = setup([], d);
    await endHqNotice(s.area);
    expect(d.hqNotice).toBe(true);
    d[`modelInstalled.${id}`] = { version: 3, files: {} };
    await endHqNotice(s.area);
    expect(d.hqNotice).toBe(false);
    delete d[`modelInstalled.${id}`]; // uninstalled later
    await migrateModels(s.area, s.files);
    expect(d.hqNotice).toBe(false);
  });
});
