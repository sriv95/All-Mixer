// Builds a tapped copy of a built extension. Usage: node build-tap.mjs <dist> <out-dist-tap>
// Copies <dist> (from `bun run build`) to <out-dist-tap> and prepends tap.js to content.js. Does not change <dist>.
import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
if (process.argv.includes('--help') || process.argv.includes('-h') || process.argv.length < 4) {
  console.log('Usage: node build-tap.mjs <dist> <out-dist-tap>');
  process.exit(process.argv.length < 4 && !process.argv.includes('--help') && !process.argv.includes('-h') ? 2 : 0);
}
const [src, out] = [resolve(process.argv[2]), resolve(process.argv[3])];
const tap = fs.readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'tap.js'), 'utf8');
if (!fs.existsSync(join(src, 'content.js'))) throw new Error(`${src}/content.js not found: run bun run build first`);
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });
const content = join(out, 'content.js');
fs.writeFileSync(content, `${tap}\n${fs.readFileSync(content, 'utf8')}`);
console.log(`tapped dist: ${out}`);
