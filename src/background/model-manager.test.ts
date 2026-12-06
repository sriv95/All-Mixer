import { describe, expect, it } from 'vitest';
import type { ModelFiles } from '../shared/model-files';
import { CHUNK, MODEL_FORMAT, chunkName, keyInstalled, keyProgress, keyRemote } from '../shared/model-store';
import { ModelManager } from './model-manager';

function memArea() {
  const d: Record<string, unknown> = {};
  return {
    d,
    get: async (k: string) => (k in d ? { [k]: d[k] } : {}),
    set: async (o: Record<string, unknown>) => void Object.assign(d, o),
    remove: async (k: string) => void delete d[k],
  };
}
function memFiles() {
  const m = new Map<string, Uint8Array>();
  const files: ModelFiles = {
    size: async (n) => m.get(n)?.length ?? -1,
    put: async (n, b) => void m.set(n, b),
    remove: async (n) => void m.delete(n),
    list: async () => [...m.keys()],
    blob: async (ns) => new Blob(ns.map((n) => m.get(n)! as BlobPart)),
  };
  return { m, files };
}

/** Building 16 MiB per request made this suite time out on a slow CI runner: build each file once. */
const cache = new Map<string, Uint8Array>();
const bytes = (len: number, v: number): Uint8Array => {
  const k = `${len}/${v}`;
  if (!cache.has(k)) cache.set(k, Uint8Array.from({ length: len }, (_, i) => (i + v) & 255));
  return cache.get(k)!;
};

const ONNX = 2 * CHUNK + 100; // 3 chunks, the last one short
const META = 50;
/** A fake HF repo: the manifest (duality-mem at `version`, legacy duality at v2, deux at v1 unless `over.noDeux`), and Range requests on v<version>/<file>. */
function server(version: number, over: { format?: number; noDeux?: boolean; fail?: (url: string, from: number) => boolean } = {}) {
  const reqs: string[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    reqs.push(url + ' ' + ((init?.headers as Record<string, string> | undefined)?.Range ?? ''));
    if (url.endsWith('/manifest.json')) {
      const models = {
        'duality-mem': { version, files: { 'duality-mem.onnx': ONNX, 'duality-mem-meta.json': META } },
        duality: { version: 2, files: { 'duality.onnx': ONNX, 'duality-meta.json': META } }, // the legacy entry for released builds
        ...(over.noDeux ? {} : { deux: { version: 1, files: { 'deux.onnx': ONNX, 'deux-meta.json': META } }, 'deux-mem': { version, files: { 'deux-mem.onnx': ONNX, 'deux-mem-meta.json': META } }, 'sw-mem': { version, files: { 'sw-mem.onnx': ONNX, 'sw-mem-meta.json': META } }, sw: { version: 1, files: { 'sw.onnx': ONNX, 'sw-meta.json': META } } }),
      };
      return new Response(JSON.stringify({ format: over.format ?? MODEL_FORMAT, models }));
    }
    const m = /bytes=(\d+)-(\d+)/.exec((init?.headers as Record<string, string>).Range)!;
    const from = +m[1], to = +m[2];
    if (over.fail?.(url, from)) return new Response('no', { status: 503 });
    const all = bytes(url.endsWith('.onnx') ? ONNX : META, version);
    return new Response(all.slice(from, to + 1), { status: 206 });
  }) as typeof fetch;
  return { fetchFn, reqs };
}

describe('ModelManager', () => {
  it('check stores the manifest; a broken or offline manifest changes nothing', async () => {
    const area = memArea();
    const { files } = memFiles();
    const mgr = new ModelManager(area as never, files, server(3).fetchFn, () => 1000);
    expect(await mgr.check()).toMatchObject({ 'duality-mem': { version: 3, checkedAt: 1000 }, deux: { version: 1 } });
    expect(area.d[keyRemote('duality-mem')]).toMatchObject({ version: 3 });
    expect(area.d[keyRemote('deux')]).toMatchObject({ version: 1 });
    expect(area.d[keyRemote('deux-mem')]).toMatchObject({ version: 3 });
    const bad = new ModelManager(area as never, files, (async () => new Response('{"version":"x"}')) as typeof fetch);
    expect(await bad.check()).toBeNull();
    const off = new ModelManager(area as never, files, (async () => { throw new Error('offline'); }) as typeof fetch);
    expect(await off.check()).toBeNull();
    expect(area.d[keyRemote('duality-mem')]).toMatchObject({ version: 3 });
  });

  it('install downloads every chunk, records the version and removes the progress record', async () => {
    const area = memArea();
    const { m, files } = memFiles();
    await new ModelManager(area as never, files, server(1).fetchFn).install('duality-mem');
    expect(area.d[keyInstalled('duality-mem')]).toEqual({ format: MODEL_FORMAT, version: 1, files: { 'duality-mem.onnx': ONNX, 'duality-mem-meta.json': META } });
    expect(keyProgress('duality-mem') in area.d).toBe(false);
    expect([...m.keys()].sort()).toEqual(['v1-duality-mem-meta.json.0000', 'v1-duality-mem.onnx.0000', 'v1-duality-mem.onnx.0001', 'v1-duality-mem.onnx.0002']);
    expect(m.get(chunkName(1, 'duality-mem.onnx', 2))!.length).toBe(100);
  });

  it('resumes: chunks already on disk are not requested again', async () => {
    const area = memArea();
    const { m, files } = memFiles();
    const s1 = server(1, { fail: (url, from) => url.endsWith('.onnx') && from === CHUNK });
    await new ModelManager(area as never, files, s1.fetchFn).install('duality-mem');
    expect(area.d[keyProgress('duality-mem')]).toMatchObject({ phase: 'error', error: expect.stringContaining('HTTP 503') });
    expect(keyInstalled('duality-mem') in area.d).toBe(false);
    expect(m.has(chunkName(1, 'duality-mem.onnx', 0))).toBe(true);
    const s2 = server(1);
    await new ModelManager(area as never, files, s2.fetchFn).install('duality-mem');
    expect(s2.reqs.filter((r) => r.includes('bytes=')).map((r) => r.split(' ')[1])).toEqual([`bytes=${CHUNK}-${2 * CHUNK - 1}`, `bytes=${2 * CHUNK}-${2 * CHUNK + 99}`]);
    expect(area.d[keyInstalled('duality-mem')]).toMatchObject({ version: 1 });
  });

  it('a short chunk is an error, not an install', async () => {
    const area = memArea();
    const { files } = memFiles();
    const f = (async (url: string) => (url.endsWith('manifest.json') ? server(1).fetchFn(url) : new Response(new Uint8Array(10), { status: 206 }))) as typeof fetch;
    await new ModelManager(area as never, files, f).install('duality-mem');
    expect(area.d[keyProgress('duality-mem')]).toMatchObject({ phase: 'error' });
    expect(keyInstalled('duality-mem') in area.d).toBe(false);
  });

  it('an update keeps the old version installed until it is complete, then prunes it', async () => {
    const area = memArea();
    const { m, files } = memFiles();
    await new ModelManager(area as never, files, server(1).fetchFn).install('duality-mem');
    await new ModelManager(area as never, files, server(2, { fail: (u, from) => u.endsWith('.onnx') && from === 2 * CHUNK }).fetchFn).install('duality-mem');
    expect(area.d[keyInstalled('duality-mem')]).toMatchObject({ version: 1 });
    expect(m.has(chunkName(1, 'duality-mem.onnx', 0))).toBe(true);
    await new ModelManager(area as never, files, server(2).fetchFn).install('duality-mem');
    expect(area.d[keyInstalled('duality-mem')]).toMatchObject({ version: 2 });
    expect([...m.keys()].every((k) => k.startsWith('v2-'))).toBe(true);
  });

  it('uninstall forgets the model and deletes its chunks, not the other models', async () => {
    const area = memArea(), { m, files } = memFiles();
    const mgr = new ModelManager(area as never, files, server(1).fetchFn);
    await mgr.install('duality-mem');
    await mgr.install('deux');
    await mgr.uninstall('duality-mem');
    expect(area.d[keyInstalled('duality-mem')]).toBeUndefined();
    expect(area.d[keyInstalled('deux-mem')]).toBeDefined();
    expect([...m.keys()].filter((n) => n.includes('duality-mem'))).toEqual([]);
    expect([...m.keys()].some((n) => n.includes('deux'))).toBe(true);
  });

  it('refuses a manifest of another format', async () => {
    const area = memArea();
    const { files } = memFiles();
    await new ModelManager(area as never, files, server(1, { format: MODEL_FORMAT + 1 }).fetchFn).install('duality-mem');
    expect(area.d[keyProgress('duality-mem')]).toMatchObject({ phase: 'error', error: expect.stringContaining('newer version') });
  });

  it('simultaneous installs share one download', async () => {
    const area = memArea();
    const { files } = memFiles();
    const s = server(1);
    const mgr = new ModelManager(area as never, files, s.fetchFn);
    await Promise.all([mgr.install('duality-mem'), mgr.install('duality-mem')]);
    expect(s.reqs.filter((r) => r.endsWith('manifest.json '))).toHaveLength(1);
  });

  it('installs duality like the other RoFormers', async () => {
    const area = memArea();
    const { m, files } = memFiles();
    await new ModelManager(area as never, files, server(1).fetchFn).install('duality-mem');
    expect(area.d[keyInstalled('duality-mem')]).toMatchObject({ version: 1, files: { 'duality-mem.onnx': ONNX, 'duality-mem-meta.json': META } });
    expect(m.has(chunkName(1, 'duality-mem.onnx', 0))).toBe(true);
  });
  it('installs each model on its own and a new duality version keeps the deux chunks', async () => {
    const area = memArea();
    const { m, files } = memFiles();
    await new ModelManager(area as never, files, server(1).fetchFn).install('duality-mem');
    await new ModelManager(area as never, files, server(1).fetchFn).install('deux');
    expect(area.d[keyInstalled('deux-mem')]).toEqual({ format: MODEL_FORMAT, version: 1, files: { 'deux-mem.onnx': ONNX, 'deux-mem-meta.json': META } });
    expect(m.has(chunkName(1, 'deux-mem.onnx', 0))).toBe(true);
    await new ModelManager(area as never, files, server(2).fetchFn).install('duality-mem');
    expect(area.d[keyInstalled('duality-mem')]).toMatchObject({ version: 2 });
    expect([...m.keys()].filter((k) => k.includes('duality-mem')).every((k) => k.startsWith('v2-'))).toBe(true);
    expect([...m.keys()].filter((k) => k.includes('deux-mem')).length).toBe(4);
  });

  it('a model missing from the manifest is an error', async () => {
    const area = memArea();
    const { files } = memFiles();
    await new ModelManager(area as never, files, server(1, { noDeux: true }).fetchFn).install('deux');
    expect(area.d[keyProgress('deux-mem')]).toMatchObject({ phase: 'error', error: expect.stringContaining('not published') });
  });

  describe('one Duality file per user', () => {
    const legacyChunks = [chunkName(2, 'duality.onnx', 0), chunkName(2, 'duality.onnx', 1), chunkName(2, 'duality-meta.json', 0)];
    const withLegacy = async () => {
      const area = memArea(), fs = memFiles();
      for (const n of legacyChunks) await fs.files.put(n, new Uint8Array(1));
      area.d[keyInstalled('duality')] = { format: MODEL_FORMAT, version: 2, files: { 'duality.onnx': ONNX, 'duality-meta.json': META } };
      return { area, ...fs };
    };

    it('a fresh install of duality downloads only the memory file, never the legacy one', async () => {
      const area = memArea(), { m, files } = memFiles(), s = server(3);
      await new ModelManager(area as never, files, s.fetchFn).install('duality');
      expect(area.d[keyInstalled('duality-mem')]).toMatchObject({ version: 3 });
      expect(keyInstalled('duality') in area.d).toBe(false);
      expect(s.reqs.some((r) => /\/duality(-meta)?\.|\/duality\.onnx/.test(r) && !r.includes('duality-mem'))).toBe(false);
      expect([...m.keys()].every((k) => k.includes('duality-mem'))).toBe(true);
    });

    it('the upgrade installs the memory file and only then removes the legacy chunks and record', async () => {
      const { area, m, files } = await withLegacy();
      await new ModelManager(area as never, files, server(3).fetchFn).install('duality');
      expect(area.d[keyInstalled('duality-mem')]).toMatchObject({ version: 3 });
      expect(keyInstalled('duality') in area.d).toBe(false);
      expect(legacyChunks.some((n) => m.has(n))).toBe(false);
      expect(m.has(chunkName(3, 'duality-mem.onnx', 2))).toBe(true);
    });

    it('a failed or interrupted memory download leaves the legacy file installed and usable', async () => {
      const { area, m, files } = await withLegacy();
      await new ModelManager(area as never, files, server(3, { fail: (u, from) => u.endsWith('.onnx') && from === 2 * CHUNK }).fetchFn).install('duality');
      expect(area.d[keyProgress('duality-mem')]).toMatchObject({ phase: 'error' });
      expect(keyInstalled('duality-mem') in area.d).toBe(false);
      expect(area.d[keyInstalled('duality')]).toMatchObject({ version: 2 });
      expect(legacyChunks.every((n) => m.has(n))).toBe(true);
      // resume: the partial chunks stay, the legacy file goes only after the last chunk
      await new ModelManager(area as never, files, server(3).fetchFn).install('duality');
      expect(legacyChunks.some((n) => m.has(n))).toBe(false);
    });

    it('uninstalling Duality removes whichever file is installed', async () => {
      const { area, m, files } = await withLegacy();
      const mgr = new ModelManager(area as never, files, server(3).fetchFn);
      await mgr.uninstall('duality');
      expect(keyInstalled('duality') in area.d).toBe(false);
      expect(m.size).toBe(0);
      await mgr.install('duality');
      await mgr.uninstall('duality');
      expect(keyInstalled('duality-mem') in area.d).toBe(false);
      expect(m.size).toBe(0);
    });
  });

  describe.each([['deux', 'deux-mem'], ['sw', 'sw-mem']] as const)('one %s file per user', (legacy, mem) => {
    const legacyChunks = [chunkName(1, `${legacy}.onnx`, 0), chunkName(1, `${legacy}.onnx`, 1), chunkName(1, `${legacy}-meta.json`, 0)];
    const withLegacy = async () => {
      const area = memArea(), fs = memFiles();
      for (const n of legacyChunks) await fs.files.put(n, new Uint8Array(1));
      area.d[keyInstalled(legacy)] = { format: MODEL_FORMAT, version: 1, files: { [`${legacy}.onnx`]: ONNX, [`${legacy}-meta.json`]: META } };
      return { area, ...fs };
    };

    it('a fresh install downloads only the memory file', async () => {
      const area = memArea(), { m, files } = memFiles(), s = server(3);
      await new ModelManager(area as never, files, s.fetchFn).install(legacy);
      expect(area.d[keyInstalled(mem)]).toMatchObject({ version: 3 });
      expect(keyInstalled(legacy) in area.d).toBe(false);
      expect(s.reqs.some((r) => r.includes(`/${legacy}.onnx`) || r.includes(`/${legacy}-meta`))).toBe(false);
      expect([...m.keys()].every((k) => k.includes(mem))).toBe(true);
    });

    it('the upgrade installs the memory file, then prunes the old file and record', async () => {
      const { area, m, files } = await withLegacy();
      await new ModelManager(area as never, files, server(3).fetchFn).install(legacy);
      expect(area.d[keyInstalled(mem)]).toMatchObject({ version: 3 });
      expect(keyInstalled(legacy) in area.d).toBe(false);
      expect(legacyChunks.some((n) => m.has(n))).toBe(false);
      expect(m.has(chunkName(3, `${mem}.onnx`, 2))).toBe(true);
    });

    it('a download failure keeps the old file, and the retry then prunes it', async () => {
      const { area, m, files } = await withLegacy();
      await new ModelManager(area as never, files, server(3, { fail: (u, from) => u.endsWith('.onnx') && from === 2 * CHUNK }).fetchFn).install(legacy);
      expect(area.d[keyProgress(mem)]).toMatchObject({ phase: 'error' });
      expect(keyInstalled(mem) in area.d).toBe(false);
      expect(area.d[keyInstalled(legacy)]).toMatchObject({ version: 1 });
      expect(legacyChunks.every((n) => m.has(n))).toBe(true);
      await new ModelManager(area as never, files, server(3).fetchFn).install(legacy);
      expect(legacyChunks.some((n) => m.has(n))).toBe(false);
    });

    it('uninstall removes whichever file is installed', async () => {
      const { area, m, files } = await withLegacy();
      const mgr = new ModelManager(area as never, files, server(3).fetchFn);
      await mgr.uninstall(legacy);
      expect(m.size).toBe(0);
      await mgr.install(legacy);
      await mgr.uninstall(legacy);
      expect(keyInstalled(mem) in area.d).toBe(false);
      expect(m.size).toBe(0);
    });
  });
});
