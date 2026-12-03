// Output equivalence of RoformerStream (src/ml/roformer.ts) against a copy of the code at a base commit.
// Usage: BASE=bf3e19b bun spike/segmem/stream_equiv.ts
// Deterministic: the same fake "model" masks (a function of the model input, so they exercise the gather and the scatter-add)
// go through old and new code; compares the output block of every step, plus the FFT alone. Shapes cover the RoFormer families:
// hop 441, one stem, overlapping mel bands (deux, roformer, Duality) at the 2 s default and a 166-frame plan; hop 512, six stems,
// one band per bin (SW). Prints max abs diff per case; exit 1 above 1e-6.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dir, '../..');
const base = process.env.BASE || 'bf3e19b';
const ref = path.join(root, 'src/ml/_ref');
fs.mkdirSync(ref, { recursive: true });
const show = (f: string) => execSync(`git show ${base}:${f}`, { cwd: root, encoding: 'utf8' });
fs.writeFileSync(path.join(ref, 'fft.js'), show('src/ml/fft.js'));
fs.copyFileSync(path.join(root, 'src/ml/fft.d.ts'), path.join(ref, 'fft.d.ts'));
fs.writeFileSync(
  path.join(ref, 'roformer.ts'),
  show('src/ml/roformer.ts').replace("'./rof-plan'", "'../rof-plan'").replace("'../worklet/protocol'", "'../../worklet/protocol'").replace("'./prof'", "'../prof'"),
);
try {
  const NEW = await import('../../src/ml/roformer');
  const OLD = await import('../../src/ml/_ref/roformer');
  const { makeGeometry } = await import('../../src/ml/rof-plan');
  const { FFT: FN } = await import('../../src/ml/fft.js');
  const { FFT: FO } = await import('../../src/ml/_ref/fft.js');
  let bad = false;
  let seed = 12345;
  const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);

  for (const n of [2048, 4096, 1024, 512, 7680, 16384]) {
    const a = new FN(n), b = new FO(n);
    for (const inv of [false, true]) {
      const r1 = Float64Array.from({ length: n }, () => rnd() - 0.5), i1 = Float64Array.from({ length: n }, () => rnd() - 0.5);
      const r2 = r1.slice(), i2 = i1.slice();
      a.transform(r1, i1, inv);
      b.transform(r2, i2, inv);
      let d = 0;
      for (let i = 0; i < n; i++) d = Math.max(d, Math.abs(r1[i] - r2[i]), Math.abs(i1[i] - i2[i]));
      console.log(`fft n=${n} inverse=${inv} max diff ${d}`);
      if (d > 0) bad = true;
    }
  }

  const BINS = 1025;
  // mel-like: 60 bands of growing width, each covering bins [lo, hi), neighbours overlap; sel lists (bin, channel) per band
  const melSel: number[] = [], melBands = new Array(BINS).fill(0);
  for (let b = 0; b < 60; b++) {
    const lo = Math.floor(b * 14.5), hi = Math.min(BINS, lo + 6 + Math.floor(b * 0.6));
    for (let k = lo; k < hi; k++) { melSel.push(2 * k, 2 * k + 1); melBands[k]++; }
  }
  const cases = [
    { name: 'deux/roformer/Duality 2s default', meta: { nFft: 2048, hop: 441, sel: melSel, bands: melBands }, g: NEW.DEFAULT_ROF_GEOMETRY, go: OLD.DEFAULT_ROF_GEOMETRY, stems: 1 },
    { name: 'deux/roformer/Duality 166 frames', meta: { nFft: 2048, hop: 441, sel: melSel, bands: melBands }, g: makeGeometry(63488, 8832, 0), go: makeGeometry(63488, 8832, 0), stems: 1 },
    { name: 'SW 6 stems hop 512', meta: { nFft: 2048, hop: 512, sel: Array.from({ length: 2 * BINS }, (_, i) => i), bands: new Array(BINS).fill(1), stems: ['a', 'b', 'c', 'd', 'e', 'f'] }, g: NEW.SW_BASE_GEOMETRY, go: OLD.SW_BASE_GEOMETRY, stems: 6 },
  ];
  for (const c of cases) {
    const sn = new NEW.RoformerStream(c.meta, c.g), so = new OLD.RoformerStream(c.meta, c.go);
    const H = c.g.block;
    let worst = 0, maxAbs = 0;
    for (let step = 0; step < 6; step++) {
      // step 0 starts from the zero history (silent frames); 3 is a digital-silence block after noise
      const inL = Float32Array.from({ length: H }, () => (step === 3 ? 0 : (rnd() * 2 - 1) * 0.3));
      const inR = Float32Array.from({ length: H }, () => (step === 3 ? 0 : (rnd() * 2 - 1) * 0.3));
      sn.analyze(inL, inR);
      so.analyze(inL, inR);
      let dx = 0;
      for (let i = 0; i < sn.x.length; i++) dx = Math.max(dx, Math.abs(sn.x[i] - so.x[i]));
      const m = new Float32Array(sn.frames * c.stems * sn.x.length / sn.frames);
      for (let t = 0; t < sn.frames; t++) for (let s = 0; s < c.stems; s++) {
        const row = (t * c.stems + s) * (sn.x.length / sn.frames);
        for (let j = 0; j < sn.x.length / sn.frames; j++) m[row + j] = 0.3 * sn.x[t * (sn.x.length / sn.frames) + j] / (1e-3 + Math.abs(sn.x[t * (sn.x.length / sn.frames) + j])) + (rnd() - 0.5) * 0.4;
      }
      for (let s = 0; s < c.stems; s++) {
        const a = [new Float32Array(H), new Float32Array(H)], b = [new Float32Array(H), new Float32Array(H)];
        sn.synthesize(m, a[0], a[1], s);
        so.synthesize(m, b[0], b[1], s);
        for (let ch = 0; ch < 2; ch++) for (let i = 0; i < H; i++) {
          const d = Math.abs(a[ch][i] - b[ch][i]);
          if (Number.isNaN(d)) { worst = NaN; continue; }
          worst = Math.max(worst, d, dx);
          maxAbs = Math.max(maxAbs, Math.abs(b[ch][i]));
        }
      }
      worst = Math.max(worst, dx);
    }
    console.log(`${c.name}: max abs diff ${worst} (output peak ${maxAbs.toFixed(3)}), model input diff included`);
    if (!(worst <= 1e-6)) bad = true;
  }
  process.exitCode = bad ? 1 : 0;
} finally {
  fs.rmSync(ref, { recursive: true, force: true });
}
