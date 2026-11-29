import { describe, expect, it, vi } from 'vitest';
import { serve } from './ml-worker';
import { MlTiming } from './timing';
import { ML_HEADER_BYTES } from '../worklet/protocol';

// Real MessageChannel transfer semantics: the buffer sent back must arrive intact, with timing diagnostics on.
describe('serve reply with timing on', () => {
  it('does not throw or reset the engine after the buffer is transferred back', async () => {
    const block = 64;
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reset = vi.fn();
    const engine = {
      block, resultOffset: 0, reset,
      process: async (d: Float32Array) => { d.fill(0.5); },
    };
    const { port1, port2 } = new MessageChannel();
    serve(port1, engine, { stallMs: 0, stallAfterMs: 0 }, new MlTiming());
    const buf = new ArrayBuffer(ML_HEADER_BYTES + 4 * block * 4);
    new Float64Array(buf, 0, 2).set([1, 0]);
    const back = await new Promise<ArrayBuffer>((res) => { port2.onmessage = (e) => res(e.data); port2.postMessage(buf, [buf]); });
    await new Promise((r) => setTimeout(r, 20));
    expect(warn).not.toHaveBeenCalled();
    expect(reset).toHaveBeenCalledTimes(1); // only the stream start, not a failed block
    expect(new Float64Array(back, 0, 2)[1]).toBe(0); // start, not -1
    expect(info.mock.calls.some((c) => String(c[0]).includes('reason=exception'))).toBe(false);
    port1.close(); port2.close();
  });
});
