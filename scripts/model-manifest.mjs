// Prepare the downloadable models (the RoFormers and the drum split model) for upload to the public Hugging Face repo
// that the extension downloads from (MODEL_BASE_URL in src/shared/model-store.ts):
//   bun run export-roformer deux                      -> models-out/deux.onnx + -meta.json
//   bun run export-scnet                              -> models-out/drums.onnx
//   bun run export-roformer guitar                    -> models-out/guitar.onnx + -meta.json
//   bun run export-compat                             -> models-out/compat-mdx.onnx + compat-vocals.onnx (fp32 Default, for GPUs without shader-f16)
//   bun run export-roformer sw                        -> models-out/sw.onnx + -meta.json (Best Instrumental, 6 stems)
//   bun run model-manifest duality-mem=3 deux-mem=3 sw-mem=3 drums=1 guitar=1 compat=1  -> models-out/hf/manifest.json + models-out/hf/v<version>/...
//   hf upload <owner>/<repo> models-out/hf .
// List every model with its version (an unchanged model keeps its number; its files are only used for the sizes).
// Upload the version folders first and manifest.json last: the extension offers an update as soon as the manifest names it.
// A new version number means new weights or a new export of the same format; a change of the file contract with
// src/ml/roformer.ts needs a new MODEL_FORMAT in the extension and here.
import { copyFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const FORMAT = 2; // MODEL_FORMAT in src/shared/model-store.ts
const IDS = ['duality-mem', 'deux-mem', 'sw-mem', 'drums', 'guitar', 'compat']; // MODEL_IDS in src/shared/model-store.ts
const filesOf = (id) => (id === 'drums' ? ['drums.onnx'] : id === 'compat' ? ['compat-mdx.onnx', 'compat-vocals.onnx'] : [`${id}.onnx`, `${id}-meta.json`]); // modelFileNames there
// shortcut: remove once old extension versions are gone. Extensions before kim2 download High quality as `roformer`, those before kara2 as `kim2`, and kara2 itself was removed later (builds that still read `kara2` need its entry); they skip ids they do not know, so listing them keeps them working and new ones ignore them. Their files stay hosted at their old version (not copied here).
export const LEGACY = {
  roformer: { version: 2, files: ['roformer.onnx', 'roformer-meta.json'] },
  kim2: { version: 1, files: ['kim2.onnx', 'kim2-meta.json'] },
  kara2: { version: 1, files: ['kara2.onnx', 'kara2-meta.json'] },
  // Released builds download High quality as `duality` (v2, no cache inputs) and would download the memory file if it kept that id. The new build uses `duality-mem` (the memory export, its own version dir) and never reads this entry.
  duality: { version: 2, files: ['duality.onnx', 'duality-meta.json'] },
  // Same for `deux` and `sw`: released builds download them under these ids; the new build downloads deux-mem and sw-mem (models-out/deux-mem.onnx, deux-mem-meta.json, sw-mem.onnx, sw-mem-meta.json) and keeps reading an installed legacy file until the upgrade completes. The legacy versions are the ones already hosted (v2 deux, v1 sw).
  deux: { version: 2, files: ['deux.onnx', 'deux-meta.json'] },
  sw: { version: 1, files: ['sw.onnx', 'sw-meta.json'] },
};
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.split('=')));
const bad = Object.entries(args).filter(([id, v]) => !IDS.includes(id) || !Number.isSafeInteger(Number(v)) || Number(v) < 1);
if (bad.length || !Object.keys(args).length) {
  console.error(`usage: node scripts/model-manifest.mjs ${IDS.map((id) => `${id}=<version, integer >= 1>`).join(' ')}`);
  process.exit(1);
}
const missing = IDS.filter((id) => !(id in args)); // a manifest without an id drops that model for users on update
if (missing.length) {
  console.error(`missing version for: ${missing.join(', ')} (list every model, an unchanged one keeps its number)`);
  process.exit(1);
}
const src = process.env.MODELS_OUT || resolve(import.meta.dirname, '../models-out');
const out = resolve(src, 'hf');
const models = {};
for (const [id, v] of Object.entries(args)) {
  const dir = resolve(out, `v${v}`);
  mkdirSync(dir, { recursive: true });
  const files = {};
  for (const f of filesOf(id)) {
    copyFileSync(resolve(src, f), resolve(dir, f));
    files[f] = statSync(resolve(dir, f)).size;
  }
  models[id] = { version: Number(v), files };
}
for (const [id, { version, files }] of Object.entries(LEGACY)) {
  models[id] = { version, files: Object.fromEntries(files.map((f) => [f, statSync(resolve(out, `v${version}`, f)).size])) };
}
writeFileSync(resolve(out, 'manifest.json'), JSON.stringify({ format: FORMAT, models }) + '\n');
console.log(`wrote ${out}/manifest.json`, JSON.stringify(models));
