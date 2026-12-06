import { describe, expect, it } from 'vitest';
import { segmemModel } from '../ml/segmem';
import { MODEL_FORMAT, MODEL_IDS, memoryState, installedIdFor, menuIdOf, MODEL_LABEL, VOCAL_MODEL_IDS, modelFileNames, modelState, parseManifest, STALL_MS, type InstalledModel, type Progress, type RemoteRecord } from './model-store';

const files = { 'duality.onnx': 100, 'duality-meta.json': 10 };
const inst = (version: number, format = MODEL_FORMAT): InstalledModel => ({ format, version, files });
const remote = (version: number, format = MODEL_FORMAT): RemoteRecord => ({ format, version, files, checkedAt: 0 });
const prog = (p: Partial<Progress>): Progress => ({ phase: 'downloading', version: 2, done: 5, total: 110, at: 1000, ...p });

const dfiles = { 'deux.onnx': 200, 'deux-meta.json': 10 };

describe('parseManifest', () => {
  it('accepts a valid manifest with one or two models', () => {
    const duality = { format: 1, version: 2, files };
    expect(parseManifest({ format: 1, models: { duality: { version: 2, files } } })).toEqual({ duality });
    expect(parseManifest({ format: 1, models: { duality: { version: 2, files }, deux: { version: 1, files: dfiles }, other: { version: 1, files } } })).toEqual({ duality, deux: { format: 1, version: 1, files: dfiles } });
  });
  it('the drum model is a single file, with no STFT metadata', () => {
    expect(modelFileNames('drums')).toEqual(['drums.onnx']);
    expect(modelFileNames('deux')).toEqual(['deux.onnx', 'deux-meta.json']);
    const drums = { 'drums.onnx': 43 };
    expect(parseManifest({ format: 2, models: { drums: { version: 1, files: drums } } })).toEqual({ drums: { format: 2, version: 1, files: drums } });
    expect(parseManifest({ format: 2, models: { drums: { version: 1, files: { 'other.onnx': 1 } } } })).toBeNull();
  });
  it('the compat model is the fp32 Default pair and not a Model menu entry', () => {
    expect(modelFileNames('compat')).toEqual(['compat-mdx.onnx', 'compat-vocals.onnx']);
    expect(VOCAL_MODEL_IDS).not.toContain('compat');
  });
  it('the guitar model has the RoFormer files', () => {
    expect(modelFileNames('guitar')).toEqual(['guitar.onnx', 'guitar-meta.json']);
  });
  it('the all-stems model is a Model menu entry with the RoFormer files, and the menu names are Best Vocal and Best Instrumental', () => {
    expect(modelFileNames('sw')).toEqual(['sw.onnx', 'sw-meta.json']);
    expect(VOCAL_MODEL_IDS).toEqual(['duality', 'deux', 'sw']);
    expect(modelFileNames('duality')).toEqual(['duality.onnx', 'duality-meta.json']);
    expect(MODEL_LABEL).toMatchObject({ duality: 'High quality', deux: 'Best Vocal', sw: 'Best Instrumental' });
    const sw = { 'sw.onnx': 359, 'sw-meta.json': 13 };
    expect(parseManifest({ format: 2, models: { sw: { version: 1, files: sw } } })).toEqual({ sw: { format: 2, version: 1, files: sw } });
  });
  it('drops a bad model entry but keeps the good ones', () => {
    expect(parseManifest({ format: 1, models: { duality: { version: 0, files }, deux: { version: 1, files: dfiles } } })).toEqual({ deux: { format: 1, version: 1, files: dfiles } });
    expect(parseManifest({ format: 1, models: { deux: { version: 1, files } } })).toBeNull(); // files of another model
  });
  it('rejects missing files, bad sizes and non-objects', () => {
    expect(parseManifest(null)).toBeNull();
    expect(parseManifest({ format: 1, models: { duality: { version: 1, files: { 'duality.onnx': 1 } } } })).toBeNull();
    expect(parseManifest({ format: 1, models: { duality: { version: 1, files: { ...files, 'duality.onnx': -1 } } } })).toBeNull();
    expect(parseManifest({ models: { duality: { version: 1, files } } })).toBeNull();
    expect(parseManifest({ format: 1, version: 1, files })).toBeNull(); // the old single-model shape
  });
});

describe('manifest with the legacy roformer entry', () => {
  const rof = { 'roformer.onnx': 460772871, 'roformer-meta.json': 19685 };
  const manifest = { format: 2, models: { duality: { version: 1, files }, roformer: { version: 2, files: rof } } };
  it('the new client gets duality and ignores roformer', () => {
    expect(Object.keys(parseManifest(manifest) ?? {})).toEqual(['duality']);
  });
  it('a released client (main: roformer in MODEL_IDS, same loop) still gets roformer', () => {
    const m = manifest.models as Record<string, { version: number; files: Record<string, number> }>;
    const ids = ['roformer', 'deux'].filter((id) => m[id] && Object.keys(m[id].files).every((f) => f.startsWith(id)));
    expect(ids).toEqual(['roformer']);
  });
});

describe('modelState', () => {
  it('files from an older extension format count as not installed (download again)', () => {
    expect(modelState(inst(1, MODEL_FORMAT - 1), remote(2), undefined, 0)).toEqual({ kind: 'missing', size: 110 });
    expect(modelState({ version: 1, files }, remote(2), undefined, 0)).toEqual({ kind: 'missing', size: 110 });
  });
  it('missing, with the size when the manifest is known', () => {
    expect(modelState(undefined, undefined, undefined, 0)).toEqual({ kind: 'missing', size: null });
    expect(modelState(undefined, remote(1), undefined, 0)).toEqual({ kind: 'missing', size: 110 });
  });
  it('downloading while the record is fresh, a stalled one counts as not running', () => {
    expect(modelState(undefined, remote(1), prog({}), 1000 + 10)).toEqual({ kind: 'downloading', done: 5, total: 110 });
    expect(modelState(undefined, remote(1), prog({}), 1000 + STALL_MS + 1)).toEqual({ kind: 'missing', size: 110 });
  });
  it('error on a first install', () => {
    expect(modelState(undefined, remote(1), prog({ phase: 'error', error: 'HTTP 503' }), 0)).toEqual({ kind: 'error', message: 'HTTP 503' });
  });
  it('ready, update, and no update from an older or other-format manifest', () => {
    expect(modelState(inst(2), remote(2), undefined, 0)).toEqual({ kind: 'ready', version: 2 });
    expect(modelState(inst(2), remote(3), undefined, 0)).toEqual({ kind: 'update', version: 3, size: 110 });
    expect(modelState(inst(2), remote(3, MODEL_FORMAT + 1), undefined, 0)).toEqual({ kind: 'ready', version: 2 });
    expect(modelState(inst(2), undefined, undefined, 0)).toEqual({ kind: 'ready', version: 2 });
  });
  it('an old error does not hide a working install', () => {
    expect(modelState(inst(2), remote(2), prog({ phase: 'error', error: 'x' }), 0)).toEqual({ kind: 'ready', version: 2 });
  });
  it('a first install needs a newer extension when only another format is published', () => {
    expect(modelState(undefined, remote(1, MODEL_FORMAT + 1), undefined, 0)).toEqual({ kind: 'incompatible' });
  });
});

describe('duality-mem', () => {
  const mfiles = { 'duality-mem.onnx': 100, 'duality-mem-meta.json': 10 };
  const manifest = { format: 2, models: { duality: { version: 2, files }, 'duality-mem': { version: 3, files: mfiles } } };

  it('a released build (2233fc4 MODEL_IDS, same loop) ignores duality-mem and keeps duality v2', () => {
    const OLD_IDS = ['duality', 'deux', 'sw', 'drums', 'guitar', 'compat'];
    const m = manifest.models as Record<string, { version: number }>;
    const seen = OLD_IDS.filter((id) => m[id]).map((id) => `${id}@${m[id].version}`);
    expect(seen).toEqual(['duality@2']);
  });
  it('the new client reads both entries, and the memory file has its own names', () => {
    expect(modelFileNames('duality-mem')).toEqual(['duality-mem.onnx', 'duality-mem-meta.json']);
    expect(Object.keys(parseManifest(manifest) ?? {}).sort()).toEqual(['duality', 'duality-mem']);
    expect(MODEL_IDS).toContain('duality');
    expect(MODEL_LABEL['duality-mem']).toBe('High quality');
  });
  it('duality resolves to the memory file when installed, else the legacy one', () => {
    expect(installedIdFor('duality', (i) => i === 'duality-mem')).toBe('duality-mem');
    expect(installedIdFor('duality', (i) => i === 'duality')).toBe('duality');
    expect(installedIdFor('drums', () => true)).toBe('drums');
  });
  it('one Duality row: update while only the legacy file is installed, ready after, nothing to offer without a memory entry', () => {
    const memRemote = { ...remote(3), files: mfiles };
    expect(memoryState({ installed: inst(2) }, { remote: memRemote }, 0)).toEqual({ kind: 'update', version: 3, size: 110 });
    expect(memoryState({ installed: inst(2) }, {}, 0)).toEqual({ kind: 'ready', version: 2 });
    expect(memoryState({}, { installed: inst(3), remote: memRemote }, 0)).toEqual({ kind: 'ready', version: 3 });
    expect(memoryState({}, { remote: memRemote }, 0)).toEqual({ kind: 'missing', size: 110 });
    expect(memoryState({ installed: inst(2) }, { remote: memRemote, progress: prog({ version: 3 }) }, 1000)).toMatchObject({ kind: 'downloading' });
    expect(memoryState({ installed: inst(2) }, { remote: memRemote, progress: prog({ phase: 'error', error: 'x' }) }, 1000)).toMatchObject({ kind: 'error' });
  });
});

describe('deux-mem and sw-mem', () => {
  const entry = (id: string, version: number) => ({ version, files: { [`${id}.onnx`]: 100, [`${id}-meta.json`]: 10 } });
  const manifest = { format: 2, models: { deux: entry('deux', 2), 'deux-mem': entry('deux-mem', 3), sw: entry('sw', 1), 'sw-mem': entry('sw-mem', 3) } };

  it('a released build (same MODEL_IDS loop, without the -mem ids) ignores them and keeps deux v2 and sw v1', () => {
    const OLD_IDS = ['duality', 'deux', 'sw', 'drums', 'guitar', 'compat'];
    const m = manifest.models as Record<string, { version: number }>;
    expect(OLD_IDS.filter((id) => m[id]).map((id) => `${id}@${m[id].version}`)).toEqual(['deux@2', 'sw@1']);
  });
  it('the new client reads all entries; the memory files have their own names and the menu label', () => {
    expect(Object.keys(parseManifest(manifest) ?? {}).sort()).toEqual(['deux', 'deux-mem', 'sw', 'sw-mem']);
    expect(modelFileNames('sw-mem')).toEqual(['sw-mem.onnx', 'sw-mem-meta.json']);
    expect(MODEL_LABEL['deux-mem']).toBe('Best Vocal');
    expect(MODEL_LABEL['sw-mem']).toBe('Best Instrumental');
  });
  it('maps to the menu id (the worker segmem kind) and resolves to the memory file when installed', () => {
    expect(menuIdOf('deux-mem')).toBe('deux');
    expect(menuIdOf('sw-mem')).toBe('sw');
    expect(menuIdOf('deux')).toBeUndefined();
    for (const id of ['duality', 'deux', 'sw'] as const) expect(segmemModel(id)).toBe(true);
    expect(installedIdFor('deux', (i) => i === 'deux-mem')).toBe('deux-mem');
    expect(installedIdFor('deux', (i) => i === 'deux')).toBe('deux');
    expect(installedIdFor('sw', (i) => i === 'sw-mem')).toBe('sw-mem');
    expect(installedIdFor('sw', (i) => i === 'deux-mem')).toBe('sw');
  });
  it('one row per model: update while only the legacy file is installed', () => {
    const memRemote = { ...remote(3), files: { 'sw-mem.onnx': 100, 'sw-mem-meta.json': 10 } };
    expect(memoryState({ installed: inst(1) }, { remote: memRemote }, 0)).toEqual({ kind: 'update', version: 3, size: 110 });
    expect(memoryState({ installed: inst(1) }, {}, 0)).toEqual({ kind: 'ready', version: 1 });
  });
});
