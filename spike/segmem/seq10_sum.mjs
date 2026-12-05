// Summarize one live8.mjs launch dir into one JSON file (used by seq10.sh).
// Usage: node seq10_sum.mjs <launch-dir> <flag 1|0> <load1 at start> <out.json>
// Reads <dir>/run-5s.log: READY record (null = planRof refused; baseMs then from the "a step takes N ms" note, if logged),
// PLAYWINDOW leaks (miss/slow in the play window), UNDERRUNS start/end (AudioContext.playbackStats), [prof] model_step of live steps (today: record has frames > 150; cached: record has model_feeds and model_total > 1200 ms; warm-up steps are 112 frames, ~0.8 s).
import fs from 'node:fs';
import path from 'node:path';
const [dir, flag, load, out] = process.argv.slice(2);
const log = fs.existsSync(path.join(dir, 'run-5s.log')) ? fs.readFileSync(path.join(dir, 'run-5s.log'), 'utf8') : '';
const m = (re) => re.exec(log);
const rd = m(/READY (\{.*\}|null)/);
const ready = rd && rd[1] !== 'null' ? JSON.parse(rd[1]) : null;
const note = m(/a step takes (\d+) ms/);
const pw = m(/PLAYWINDOW leaks miss (\d+) slow (\d+) total (\d+)/);
const ur = m(/UNDERRUNS start (\[.*?\]) end (\[.*\])/);
const ctxs = (s) => (s ? JSON.parse(s) : []);
const sum = (a, k) => a.reduce((t, c) => t + (c.ps ? c.ps[k] : 0), 0);
let under = null;
if (ur) {
  const a = ctxs(ur[1]), b = ctxs(ur[2]);
  under = { available: b.some((c) => c.ps), events: sum(b, 'e') - sum(a, 'e'), durationS: +(sum(b, 'd') - sum(a, 'd')).toFixed(4), totalS: +(sum(b, 'tot') - sum(a, 'tot')).toFixed(1) };
}
const recs = new Map();
for (const l of log.split('\n')) { const x = /\[prof\] (\{.*\})/.exec(l); if (x) try { const r = JSON.parse(x[1]); recs.set(r.i, r); } catch {} }
const steps = [...recs.values()].filter((r) => (r.frames > 150 && r.model_step !== undefined) || (r.model_feeds !== undefined && r.model_total > 1200)).map((r) => r.model_step ?? r.model_total).filter(Number.isFinite).sort((a, b) => a - b);
const q = (p) => steps.length ? steps[Math.floor(p * (steps.length - 1))] : null;
const res = {
  side: flag === '1' ? 'cached' : 'today', flag: +flag, loadAtStart: +load,
  accepted: !!ready, baseMs: ready ? +ready.baseMs.toFixed(1) : note ? +note[1] : null, frames: ready?.frames ?? null,
  played: !!pw, misses: pw ? +pw[1] : null, slow: pw ? +pw[2] : null, leakLinesTotal: pw ? +pw[3] : null,
  underruns: under, stepN: pw ? steps.length : 0, stepP50: pw ? q(0.5) : null, stepMax: pw && steps.length ? steps[steps.length - 1] : null,
};
fs.writeFileSync(out, JSON.stringify(res, null, 1) + '\n');
