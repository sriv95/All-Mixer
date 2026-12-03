// s7: planRof decision for a given baseMs and delay (read-only import of src/ml/rof-plan.ts). Usage: bun spike/segmem/plan7.ts <baseMs> [delayS...]
import { planRof, gateMs, MARGIN, stepMs, BASE_FRAMES } from '../../src/ml/rof-plan';
const base = Number(process.argv[2]);
for (const d of (process.argv.slice(3).length ? process.argv.slice(3) : ['3', '4']).map(Number)) {
  const g = planRof(d * 44100, base, [], 441);
  console.log(`base ${base} delay ${d}s ->`, g ? `ok frames ${g.frames} block ${g.block} latency ${g.latency} gate ${gateMs(g).toFixed(0)}ms step ${stepMs(g.frames, base).toFixed(0)}` : 'REFUSED', 'MARGIN', MARGIN);
}
