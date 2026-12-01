if (process.argv.includes('--help') || process.argv.includes('-h')) { console.log(`${(await import('node:fs')).readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 6).join('\n')}`); process.exit(0); }
// node analyze.mjs <run.jsonl> : per-change table of picture vs sound (media seconds), marker clip (marker.mp4, gen-marker.mjs)
// Same columns as the earlier analyzer. Env: TL=1 timeline, DBG=1 prints heard-vs-picture offset stats.
import fs from 'node:fs';
const [jl] = process.argv.slice(2);
const rows = fs.readFileSync(jl, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const smp = rows.filter((r) => r.w2);
const t0 = smp[0].w2 - smp[0].w * 1000;
// tap ticks: [t, id, rms, ia, ib, ra, rb]; per 20 ms slot keep the id with the largest rms (an2 used max rms too)
const byT = new Map();
for (const r of rows) if (r.console?.startsWith('[All Mixer tap] [')) for (const e of JSON.parse(r.console.slice(16))) { const k = Math.round(e[0] / 20); const o = byT.get(k); if (!o || e[2] > o[2]) byT.set(k, e); }
const ks = [...byT.keys()].sort((a, b) => a - b);
// picture (14-bit frame counter, no wrap: clip is longer than the run)
const P = smp.map((r) => ({ t: r.w2, ct: r.ct, pic: r.ob !== null ? r.ob / 25 : r.vb !== null ? r.vb / 25 : null, ov: r.ovShown, held: r.held, paused: r.paused, eng: r.eng, vd: r.vdelay }));
for (let i = 1; i < P.length - 1; i++) { const a = P[i - 1].pic, b = P[i].pic, c = P[i + 1].pic; if (a != null && b != null && c != null && Math.abs(a - c) < 0.6 && Math.abs(b - a) > 0.6) P[i].pic = a; }
const near = (arr, t) => { let lo = 0, hi = arr.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m].t < t) lo = m + 1; else hi = m; } return arr[lo]; };
// heard-time decoder: burst = run of ticks with a clean two-tone symbol; symbol s=ia+12*ib; k = s mod 144, burst at media 0.5k s
const ok = (e) => e && e[3] >= 0 && e[4] >= 0 && e[5] > 0.5 && e[6] > 0.5;
const bursts = []; let run = [];
const flush = () => { if (run.length >= 3) { const cnt = new Map(); for (const e of run) { const s = e[3] + 12 * e[4]; cnt.set(s, (cnt.get(s) ?? 0) + 1); } const [s, n] = [...cnt].sort((a, b) => b[1] - a[1])[0]; if (n >= 3) bursts.push({ t: run[0][0] - 10, s }); } run = []; };
for (let k = ks[0]; k <= ks[ks.length - 1]; k++) { const e = byT.get(k); if (ok(e)) run.push(e); else if (run.length && !ok(byT.get(k + 1)) && !ok(byT.get(k + 2))) flush(); }
flush();
// unwrap symbol to media time: first burst vs picture, then continuity (+-36 s, period 72 s)
let prev = null;
for (const b of bursts) {
  let ref; if (prev) ref = prev.m + (b.t - prev.t) / 1000; else { const p = near(P, b.t); ref = p.pic ?? p.ct; }
  const base = b.s * 0.5, per = 72; b.m = base + per * Math.round((ref - base) / per); prev = b;
}
// heard events on 0.5 s grid of bursts + silent marks where tap ticks exist but carry no sound
const heard = bursts.map((b) => ({ t: b.t, m: b.m, silent: false }));
for (let k = ks[0] + 15; k <= ks[ks.length - 1] - 15; k += 25) { const t = k * 20; let mx = 0, n = 0; for (let i = k - 15; i <= k + 15; i++) { const e = byT.get(i); if (e) { n++; mx = Math.max(mx, e[2]); } } if (n > 20 && mx < 3e-3) heard.push({ t, m: null, silent: true }); }
heard.sort((a, b) => a.t - b.t);
const changes = rows.filter((r) => r.mark === 'change').map((r) => ({ t: t0 + r.w * 1000, d: r.delayS }));
const done = rows.find((r) => r.mark === 'done'); const endT = done ? t0 + done.w * 1000 : P.at(-1).t;
const fmt = (n) => n.toFixed(1);
const rep = (c, e, i) => {
  const ps = P.filter((p) => p.t >= c.t - 2000 && p.t <= e);
  let noSnd = 0, wrong = 0, skip = 0, rp = 0, hold = 0;
  // Warm-up hold mutes ML on purpose, and the page sampler stalls ~0.3 s at the popup click. Silence from 0.5 s before the first held sample
  // to the last held sample is expected, not "silent picture". Silent picture and wrong sound credit at most 0.15 s per sample, so their
  // time resolution is 0.15 s (a stalled sample no longer books its whole gap). Skip, replay and audio columns are unchanged.
  const holdWin = []; for (const p of ps) if (p.held && p.t >= c.t) { const w = holdWin.at(-1); if (w && p.t - w[1] <= 1000) w[1] = p.t; else holdWin.push([p.t - 500, p.t]); }
  for (let k = 1; k < ps.length; k++) {
    const dt = (ps[k].t - ps[k - 1].t) / 1000; const a = ps[k - 1], bb = ps[k];
    if (a.pic === null || bb.pic === null) continue;
    const dp = bb.pic - a.pic; // no 240 s wrap
    if (bb.t < c.t) continue;
    if (bb.held || bb.paused) hold += dt;
    if (dp > dt + 0.25) skip += dp - dt; else if (dp < -0.25) rp += -dp;
    if (dp > 0.5 * dt) { // picture moving
      const h = near(heard, bb.t); if (!h || Math.abs(h.t - bb.t) > 350) continue; // bursts come every 0.5 s
      const cdt = Math.min(dt, 0.15); if (h.silent) { if (!holdWin.some((w) => bb.t >= w[0] && bb.t <= w[1])) noSnd += cdt; } else if (Math.abs(h.m + (bb.t - h.t) / 1000 - bb.pic) > 0.4) wrong += cdt; // audio advanced to now at 1x
    }
  }
  const hs = heard.filter((h) => h.t >= c.t && h.t <= e); let aSkip = 0, aRep = 0, last = null, silent = 0;
  for (const h of hs) { if (h.silent) { silent += 0.5; continue; } if (last) { const dt = (h.t - last.t) / 1000; const dm = h.m - last.m; if (dm > dt + 0.25) aSkip += dm - dt; else if (dm < -0.25) aRep += -dm; } last = h; }
  return `#${i + 1}    ${c.d}s  | ${fmt(noSnd)}  ${fmt(wrong)}  ${fmt(skip)}  ${fmt(rp)} | ${fmt(aSkip)} ${fmt(aRep)} | ${fmt(hold)} ${fmt(silent)}`;
};
if (process.env.DBG) { const d = bursts.map((b) => { const p = near(P, b.t); return p.pic == null ? null : b.m - p.pic; }).filter((x) => x !== null).sort((a, b) => a - b); console.log('bursts', bursts.length, 'heard-pic offset p5/p50/p95', d[Math.floor(d.length * .05)]?.toFixed(2), d[d.length >> 1]?.toFixed(2), d[Math.floor(d.length * .95)]?.toFixed(2)); }
console.log('change  d  | picNoSound_s  picWrongSound_s  picSkipped_s  picReplayed_s | audSkipped_s audReplayed_s | holdSpan_s heard-silent_s (from click to +65s)');
if (!changes.length) console.log(rep({ t: smp[0].w2, d: 'none' }, endT, 0));
changes.forEach((c, i) => console.log(rep(c, Math.min(i + 1 < changes.length ? changes[i + 1].t : endT, c.t + 65000), i)));
if (process.env.TL) for (const c of changes) { console.log('--- change', c.d); for (let t = c.t - 4000; t < Math.min(c.t + 40000, endT); t += 1000) { const p = near(P, t), h = near(heard.filter((x) => !x.silent), t); console.log(`${((t - c.t) / 1000).toFixed(0).padStart(4)}s pic=${p.pic?.toFixed(1)} ov=${p.ov ? 1 : 0} h=${p.held ? 1 : 0} eng=${p.eng ?? ''} heard=${Math.abs(h.t - t) < 700 ? h.m.toFixed(1) : 'none'} d=${Math.abs(h.t - t) < 700 && p.pic != null ? (h.m - p.pic).toFixed(1) : ''}`); } }
