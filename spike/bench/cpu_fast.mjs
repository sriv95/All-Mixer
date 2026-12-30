// CPU (wasm) vs WebGPU timing of the Fast model in real Chrome. Write-up: CPU_FAST.md.
//   node spike/bench/cpu_fast.mjs [--sets wasm,webgpu,fp16,bundle,native] [--threads 1,2,4,8] [--T 64,96,128,256]
//                                 [--steps 20] [--out spike/bench/cpu_fast_results.json]
// Cells already in the out file are replaced, others kept, so a subset run updates the table. Then: bun spike/bench/cpu_fast_report.ts
// Models are copied to spike/bench/results/cpu_fast/ (gitignored). Needs ffmpeg, bun, Chrome. Throwaway profile.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const work = path.join(here, 'results/cpu_fast');
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const list = (k, d) => (args[k] ?? d).split(',');
const sets = list('sets', 'wasm,webgpu,fp16,bundle,native');
const hw = os.cpus().length;
const threads = list('threads', [...new Set([1, 2, 4, hw / 2, hw])].join(',')).map(Number);
const Ts = list('T', '64,96,128,256').map(Number);
const STEPS = Number(args.steps ?? 20), WARM = 3;
const outFile = path.resolve(args.out ?? path.join(here, 'cpu_fast_results.json'));
const MAIN = process.env.ALLMIXER_PROGRESS ?? '/Users/sriv/Space/progress/All-Mixer/teacher-distill-results/mdx_r4';

fs.mkdirSync(work, { recursive: true });
const models = {
  'mdx32.onnx': [path.join(MAIN, 'mdx_r4_fp32.onnx'), path.join(root, '.cache/models/compat-mdx-v3.onnx')],
  'spl32.onnx': [path.join(root, 'models-out/compat-vocals.onnx')],
  'mdx16.onnx': [path.join(root, 'public/ml/mdx.onnx')],
  'spl16.onnx': [path.join(root, 'public/ml/vocals.onnx')],
};
for (const [name, src] of Object.entries(models)) fs.copyFileSync(src.find((p) => fs.existsSync(p)), path.join(work, name));
const sha = Object.fromEntries(Object.keys(models).map((n) => [n, execFileSync('shasum', ['-a', '256', path.join(work, n)]).toString().slice(0, 64)]));
// Real audio: the mixes of the spike clips, 44.1 kHz stereo float32.
const clips = fs.readdirSync(path.join(root, 'spike/clips/wav')).sort().map((d) => path.join(root, 'spike/clips/wav', d, 'mix.wav'));
const pcm = Buffer.concat(clips.map((c) => execFileSync('ffmpeg', ['-v', 'error', '-i', c, '-f', 'f32le', '-ac', '2', '-ar', '44100', '-'], { maxBuffer: 1 << 28 })));
fs.writeFileSync(path.join(work, 'mix.f32'), pcm);
execFileSync('bun', ['build', path.join(here, 'cpu_fast_worker.ts'), '--outfile', path.join(work, 'worker.js'), '--target=browser', '--format=esm'], { stdio: 'ignore' });

const ortDir = path.join(root, 'node_modules/onnxruntime-web/dist');
const mime = { '.html': 'text/html', '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  const head = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' };
  if (u === '/') return res.writeHead(200, { ...head, 'Content-Type': 'text/html' }).end('<!doctype html><title>cpu bench</title>');
  const p = u.startsWith('/ort/') ? path.join(ortDir, path.basename(u)) : u.startsWith('/data/') ? path.join(work, path.basename(u)) : path.join(work, 'worker.js');
  if (!fs.existsSync(p)) return res.writeHead(404, head).end();
  res.writeHead(200, { ...head, 'Content-Type': mime[path.extname(p)] || 'application/octet-stream', 'Content-Length': fs.statSync(p).size });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;

/** RSS (MB) of this run's renderer and GPU processes, found by the profile dir. */
function rss(profile) {
  const out = spawnSync('ps', ['-Axww', '-o', 'rss=,command='], { maxBuffer: 1 << 26 }).stdout.toString();
  const r = { renderer: 0, gpu: 0 };
  for (const line of out.split('\n')) {
    if (!line.includes(profile)) continue;
    const mb = parseInt(line, 10) / 1024;
    if (line.includes('--type=renderer')) r.renderer = Math.max(r.renderer, mb);
    if (line.includes('--type=gpu-process')) r.gpu = Math.max(r.gpu, mb);
  }
  return r;
}

const pct = (a, q) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]; };
const stats = (steps) => Object.fromEntries(Object.keys(steps[0]).map((k) => [k, { p50: pct(steps.map((s) => s[k]), 0.5), p90: pct(steps.map((s) => s[k]), 0.9) }]));

const saved = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : { cells: {} };
const dumps = {};
const save = () => fs.writeFileSync(outFile, JSON.stringify(saved, null, 1) + '\n');
saved.meta = {
  date: new Date().toISOString(), chip: execFileSync('sysctl', ['-n', 'machdep.cpu.brand_string']).toString().trim(), cores: hw,
  memGB: os.totalmem() / 2 ** 30, ort: JSON.parse(fs.readFileSync(path.join(ortDir, '../package.json'))).version, sha, audioS: pcm.length / 8 / 44100,
};

async function run(c) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'am-cpubench-'));
  const ctx = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: false, args: ['--enable-unsafe-webgpu', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'] });
  const peak = { renderer: 0, gpu: 0 };
  let timer;
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(url);
    saved.meta.chrome = ctx.browser()?.version();
    timer = setInterval(() => { const r = rss(profile); peak.renderer = Math.max(peak.renderer, r.renderer); peak.gpu = Math.max(peak.gpu, r.gpu); }, 500);
    const load = os.loadavg()[0];
    const r = await page.evaluate((c) => new Promise((resolve) => {
      const w = new Worker('/worker.js', { type: 'module' });
      w.onerror = (e) => resolve({ error: e.message });
      w.onmessage = (e) => {
        const m = e.data;
        if (m.dump) for (const k of Object.keys(m.dump)) { // base64: fast enough to cross the protocol
          const u = new Uint8Array(m.dump[k].buffer);
          let s = '';
          for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
          m.dump[k] = btoa(s);
        }
        resolve(m);
      };
      w.postMessage(c);
    }), c);
    if (r.error) throw new Error(r.error);
    if (r.dump) dumps[c.key] = Object.fromEntries(Object.entries(r.dump).map(([k, v]) => { const b = Buffer.from(v, 'base64'); return [k, new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length))]; }));
    return { ...c, ...r.info, load: [load, os.loadavg()[0]], peakMB: peak, stats: stats(r.steps), n: r.steps.length, steps: r.steps.map((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, Math.round(v * 10) / 10]))) };
  } finally {
    clearInterval(timer);
    await ctx.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

const cells = [];
const cell = (set, lib, ep, fp, t, T) => ({ key: `${set}/t${t}/T${T}`, set, lib, ep, mdx: `mdx${fp}.onnx`, spl: `spl${fp}.onnx`, threads: t, T, steps: STEPS, warm: WARM, dump: (T === 64 || T === 128) && (set !== 'wasm' || t === 4) });
for (const T of Ts) {
  if (sets.includes('webgpu')) cells.push(cell('webgpu', 'webgpu', 'webgpu', 32, 1, T));
  if (sets.includes('fp16')) cells.push(cell('fp16', 'webgpu', 'webgpu', 16, 1, T));
}
if (sets.includes('wasm')) for (const t of threads) for (const T of Ts) cells.push(cell('wasm', 'wasm', 'wasm', 32, t, T));
if (sets.includes('bundle')) cells.push(cell('bundle', 'webgpu', 'wasm', 32, 4, 128));

let failed = 0;
for (const c of cells) {
  try {
    const r = await run(c);
    saved.cells[c.key] = r;
    save();
    console.log(c.key, `total p50 ${r.stats.total.p50.toFixed(0)} p90 ${r.stats.total.p90.toFixed(0)} mdx+fft ${r.stats.mdxFft.p50.toFixed(0)} rtf ${(r.stats.total.p50 / (r.block / 44.1)).toFixed(2)} rss ${r.peakMB.renderer.toFixed(0)}/${r.peakMB.gpu.toFixed(0)} iso ${r.crossOriginIsolated} load ${r.load[0].toFixed(1)}`);
  } catch (e) {
    console.log(c.key, 'FAILED', String(e).slice(0, 400));
    if (++failed >= 2) break;
  }
}
server.close();

// Output check: browser outputs and native ORT on the same inputs.
const diff = (ref, a) => {
  let max = 0, s = 0, n = 0;
  for (let i = 0; i < ref.length; i++) { const d = ref[i] - a[i]; max = Math.max(max, Math.abs(d)); s += ref[i] * ref[i]; n += d * d; }
  return { maxAbs: max, sdrDb: 10 * Math.log10(s / n) };
};
if (sets.includes('native')) {
  const py = path.join(root, '.venv/bin/python');
  for (const T of Ts.filter((T) => dumps[`wasm/t4/T${T}`])) {
    const w = dumps[`wasm/t4/T${T}`];
    for (const k of ['x', 'splX']) fs.writeFileSync(path.join(work, `${k}.bin`), Buffer.from(w[k].buffer));
    const r = JSON.parse(execFileSync(py, [path.join(here, 'cpu_fast_native.py'), work, String(T), String(STEPS)]).toString());
    const read = (f) => { const b = fs.readFileSync(path.join(work, f)); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
    const native = { y: read('y.bin'), splY: read('splY.bin') };
    const row = { mdxMs: r.mdx, ort: r.ort, load: os.loadavg()[0] };
    for (const [name, k] of [['mdx', 'y'], ['spleeter', 'splY']]) {
      row[name] = { 'wasm vs native fp32': diff(native[k], w[k]) };
      for (const set of ['webgpu', 'fp16']) {
        const g = dumps[`${set}/t1/T${T}`];
        if (!g) continue;
        row[name][`wasm vs ${set}`] = diff(g[k], w[k]);
        row[name][`${set} vs native fp32`] = diff(native[k], g[k]);
      }
    }
    const old = (saved.output ??= {})[`T${T}`]; // a subset run keeps the WebGPU comparisons of an earlier full run
    for (const n of ["mdx", "spleeter"]) row[n] = { ...old?.[n], ...row[n] };
    saved.output[`T${T}`] = row;
    console.log('output', T, JSON.stringify(row));
  }
}
save();
process.exit(failed ? 1 : 0);
