import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../shared/settings';
import { TabStore, hostOf, tabKey, type KeyValueArea } from './tab-store';

function memoryArea(): KeyValueArea & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(key) {
      return data.has(key) ? { [key]: data.get(key) } : {};
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) data.set(k, v);
    },
    async remove(key) {
      data.delete(key);
    },
  };
}

describe('TabStore', () => {
  it('returns defaults for an unknown tab', async () => {
    expect(await new TabStore(memoryArea()).get(1)).toEqual(DEFAULT_SETTINGS);
  });

  it('keeps settings per tab', async () => {
    const store = new TabStore(memoryArea());
    await store.set(1, { ...DEFAULT_SETTINGS, masterPct: 400 });
    await store.set(2, { ...DEFAULT_SETTINGS, mode: 'separate' });
    expect((await store.get(1)).masterPct).toBe(400);
    expect((await store.get(2)).masterPct).toBe(100);
    expect((await store.get(2)).mode).toBe('separate');
  });

  it('normalizes what it stores', async () => {
    const area = memoryArea();
    const saved = await new TabStore(area).set(3, { masterPct: 9999 });
    expect(saved.masterPct).toBe(600);
    expect(area.data.get(tabKey(3))).toEqual(saved);
  });

  it('drops separationQuality from settings stored by an older version', async () => {
    const area = memoryArea();
    area.data.set(tabKey(4), { ...DEFAULT_SETTINGS, mode: 'separate', separationQuality: 'light' });
    const got = await new TabStore(area).get(4);
    expect(got).toEqual({ ...DEFAULT_SETTINGS, mode: 'separate' });
    expect('separationQuality' in got).toBe(false);
    const saved = await new TabStore(area).set(4, { ...got, separationQuality: 'quality' });
    expect('separationQuality' in saved).toBe(false);
    expect('separationQuality' in (area.data.get(tabKey(4)) as object)).toBe(false);
  });

  it('removes a closed tab', async () => {
    const area = memoryArea();
    const store = new TabStore(area);
    await store.set(5, { masterPct: 300 });
    await store.remove(5);
    expect(area.data.size).toBe(0);
    expect(await store.get(5)).toEqual(DEFAULT_SETTINGS);
  });
});

describe('TabStore per-site Separate settings', () => {
  const sep = { ...DEFAULT_SETTINGS, mode: 'separate' as const };
  const setup = () => {
    const session = memoryArea();
    const local = memoryArea();
    return { session, local, store: new TabStore(session, local) };
  };

  it('uses defaults when the site has nothing saved', async () => {
    const { store } = setup();
    await store.sync(1, 'a.com');
    const got = await store.set(1, { ...sep, vocalPct: 30, mlModel: 'sw' }, 'a.com');
    expect(got.mode).toBe('separate');
    expect(got.vocalPct).toBe(DEFAULT_SETTINGS.vocalPct);
    expect(got.mlModel).toBe(DEFAULT_SETTINGS.mlModel);
  });

  it('saves Separate settings per host in the persistent area and loads them when Separate is turned on', async () => {
    const { store, local } = setup();
    await store.sync(1, 'a.com');
    await store.set(1, sep, 'a.com'); // turn on
    await store.set(1, { ...sep, vocalPct: 20, drumsPct: 40 }, 'a.com'); // edit
    expect(local.data.has('site:a.com')).toBe(true);
    expect(local.data.has('site:b.com')).toBe(false);
    // Another tab, same host: on loads the saved settings, whatever the popup posted.
    await store.sync(2, 'a.com');
    const got = await store.set(2, { ...sep, vocalPct: 99 }, 'a.com');
    expect(got.vocalPct).toBe(20);
    expect(got.drumsPct).toBe(40);
    // Another host is untouched.
    await store.sync(3, 'b.com');
    expect((await store.set(3, sep, 'b.com')).vocalPct).toBe(100);
    // Survives a restart: a new store over the same persistent area, empty session.
    const fresh = new TabStore(memoryArea(), local);
    await fresh.sync(4, 'a.com');
    expect((await fresh.set(4, sep, 'a.com')).vocalPct).toBe(20);
  });

  it('keeps Default-mode settings per tab, not per site', async () => {
    const { store, local } = setup();
    await store.sync(1, 'a.com');
    await store.set(1, { ...DEFAULT_SETTINGS, masterPct: 300, pitch: 2, reverbMix: 10 }, 'a.com');
    expect(local.data.size).toBe(0);
    await store.set(1, { ...sep, masterPct: 300, pitch: 2, reverbMix: 10 }, 'a.com');
    await store.set(1, { ...sep, masterPct: 300, pitch: 2, reverbMix: 10, vocalPct: 5 }, 'a.com');
    expect(local.data.get('site:a.com')).not.toHaveProperty('masterPct');
    await store.sync(2, 'a.com');
    expect((await store.set(2, { ...sep, masterPct: 150 }, 'a.com')).masterPct).toBe(150);
  });

  it('keeps the mode on a reload or same-host navigation', async () => {
    const { store } = setup();
    await store.sync(1, 'a.com');
    await store.set(1, sep, 'a.com');
    const r = await store.sync(1, 'a.com');
    expect(r.reset).toBe(false);
    expect(r.settings.mode).toBe('separate');
  });

  it('starts a new tab in Default even when the host has saved Separate settings', async () => {
    const { store } = setup();
    await store.sync(1, 'a.com');
    await store.set(1, sep, 'a.com');
    await store.set(1, { ...sep, vocalPct: 20 }, 'a.com');
    const r = await store.sync(2, 'a.com');
    expect(r.settings.mode).toBe('default');
    expect(r.reset).toBe(false);
  });

  it('resets to Default every time the hostname changes, even to a host with saved settings', async () => {
    const { store } = setup();
    await store.sync(1, 'a.com');
    await store.set(1, sep, 'a.com');
    await store.set(1, { ...sep, vocalPct: 20 }, 'a.com');
    for (const host of ['b.com', 'a.com', 'b.com', 'a.com']) {
      expect((await store.sync(1, host)).settings.mode).toBe('default');
      expect((await store.set(1, sep, host)).mode).toBe('separate');
      expect((await store.sync(1, host)).settings.mode).toBe('separate');
      const moved = await store.sync(1, host === 'a.com' ? 'b.com' : 'a.com');
      expect(moved.reset).toBe(true);
      expect(moved.settings.mode).toBe('default');
    }
  });

  it('forgets the recorded host when the tab closes', async () => {
    const { store, session } = setup();
    await store.sync(1, 'a.com');
    await store.remove(1);
    expect(session.data.size).toBe(0);
  });
});

describe('hostOf', () => {
  it('returns the hostname or null', () => {
    expect(hostOf('https://www.youtube.com/watch?v=1')).toBe('www.youtube.com');
    expect(hostOf(undefined)).toBeNull();
    expect(hostOf('not a url')).toBeNull();
  });
});
