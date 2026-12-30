// Probe page, used both as the iframe inside YouTube and as the offscreen document.
const offscreen = location.search === '?offscreen';
const b64 = (f) => { const u = new Uint8Array(f.buffer); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return new Float32Array(u.buffer); };

/** Can this context make a shared wasm memory, hand it to a worker, and see the worker's write? */
async function probe() {
  const r = { crossOriginIsolated: self.crossOriginIsolated, SharedArrayBuffer: typeof SharedArrayBuffer, create: null, post: null };
  let mem;
  try { mem = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }); r.create = `ok (${mem.buffer.constructor.name})`; } catch (e) { r.create = String(e); return r; }
  const w = new Worker('echo.js');
  r.post = await new Promise((done) => {
    const timer = setTimeout(() => done('no answer in 3 s'), 3000);
    w.onmessage = (e) => { clearTimeout(timer); done(e.data === 'ok' && new Int32Array(mem.buffer)[0] === 42 ? 'ok (worker write seen)' : String(e.data)); };
    try { w.postMessage(mem); } catch (e) { clearTimeout(timer); done(String(e)); }
  });
  w.terminate();
  return r;
}

/** One bench cell (cpu_fast_worker.ts) in a worker of this context. */
const cell = (c) => new Promise((done) => {
  const w = new Worker('worker.js', { type: 'module' });
  w.onerror = (e) => done({ error: e.message || 'worker error' });
  w.onmessage = (e) => { w.terminate(); done(e.data); };
  w.postMessage(c);
});

if (offscreen) {
  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (m.cmd === 'probe') { probe().then(reply); return true; }
    if (m.cmd === 'echo') { // one step's PCM in, four stereo-half planes out (Vk and vocal, L and R)
      const x = unb64(m.pcm), out = new Float32Array(2 * x.length);
      out.set(x); out.set(x, x.length);
      reply({ pcm: b64(out) });
      return;
    }
    if (m.cmd === 'cell') { cell(m.c).then(reply); return true; }
  });
} else {
  addEventListener('message', async (e) => {
    const m = e.data;
    if (m?.cmd === 'probe') parent.postMessage({ from: 'probe-frame', result: await probe() }, '*');
    if (m?.cmd === 'cell') parent.postMessage({ from: 'probe-frame', result: { cell: await cell(m.c) } }, '*');
    if (m?.cmd === 'roundtrip') {
      // block samples per channel, stereo float32 noise; base64 because extension messages are JSON
      const pcm = Float32Array.from({ length: 2 * m.block }, () => Math.random() * 2 - 1);
      const ms = [];
      let error;
      for (let i = 0; i < 23; i++) {
        const a = performance.now();
        const r = await chrome.runtime.sendMessage({ cmd: 'echo', pcm: b64(pcm) });
        const back = r?.pcm ? unb64(r.pcm) : null;
        if (!back || back.length !== 4 * m.block || back[back.length - 1] !== pcm[pcm.length - 1]) { error = 'bad reply'; break; }
        if (i >= 3) ms.push(performance.now() - a);
      }
      // Would a zero-copy-ish channel reach the offscreen document from here? (storage partitioning)
      const bc = new BroadcastChannel('probe');
      bc.postMessage('ping');
      const broadcast = await new Promise((done) => { bc.onmessage = () => done(true); setTimeout(() => done(false), 1500); });
      parent.postMessage({ from: 'probe-frame', result: { block: m.block, ms, error, broadcast } }, '*');
    }
  });
  parent.postMessage({ from: 'probe-frame', loaded: true }, '*');
}
if (offscreen) new BroadcastChannel('probe').onmessage = function () { this.postMessage('pong'); };
