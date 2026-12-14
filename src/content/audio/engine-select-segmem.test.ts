import { describe, expect, it, vi } from 'vitest';
import type { FromMlWorker, MlModel } from '../../worklet/protocol';
import type { SegmemMode } from '../../shared/segmem-mode';
import { EngineSelector, type MlHostLike } from './engine-select';

class FakeHost implements MlHostLike {
  onStatus: ((m: FromMlWorker) => void) | null = null;
  start(cb: (m: FromMlWorker) => void) {
    this.onStatus = cb;
    return {} as MessagePort;
  }
  dispose() {}
}
function setup() {
  const hosts: FakeHost[] = [];
  const modes: SegmemMode[] = [];
  const chain = { setMlPort: vi.fn(), setMlGeometry: vi.fn(), setEngine: vi.fn(() => true), canRunMl: vi.fn(() => true), onLatencyChange: () => () => {} };
  const sel = new EngineSelector(chain, (_m, _d, _dr, _g, _gu, segmemMode) => {
    const h = new FakeHost();
    hosts.push(h);
    modes.push(segmemMode);
    return h;
  });
  return { sel, hosts, modes };
}
const req = (model: MlModel, segmemMode?: SegmemMode) => ({ on: true, model, segmemMode });

describe('EngineSelector Session memory', () => {
  it('the mode goes to the host; a change while on rebuilds for a memory model', () => {
    const { sel, hosts, modes } = setup();
    sel.update(req('duality', 'auto'));
    sel.update(req('duality', 'on'));
    sel.update(req('duality', 'on')); // unchanged: no rebuild
    sel.update(req('duality', 'off'));
    expect(hosts).toHaveLength(3);
    expect(modes).toEqual(['auto', 'on', 'off']);
  });
  it('deux and sw rebuild too', () => {
    for (const m of ['deux', 'sw'] as const) {
      const { sel, hosts } = setup();
      sel.update(req(m, 'auto'));
      sel.update(req(m, 'off'));
      expect(hosts).toHaveLength(2);
    }
  });
  it('mdx does not rebuild and always gets auto', () => {
    const { sel, hosts, modes } = setup();
    sel.update(req('mdx', 'auto'));
    sel.update(req('mdx', 'on'));
    sel.update(req('mdx', 'off'));
    expect(hosts).toHaveLength(1);
    expect(modes).toEqual(['auto']);
  });
  it('an absent mode is auto', () => {
    const { sel, modes } = setup();
    sel.update(req('duality'));
    expect(modes).toEqual(['auto']);
  });
});
