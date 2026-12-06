import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('exits non-zero naming the ids that have no version', () => {
  const r = spawnSync('node', ['scripts/model-manifest.mjs', 'duality-mem=1', 'deux=2'], { encoding: 'utf8' });
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('missing version for: sw, drums, guitar, compat');
});

it('lists duality at v2 (not copied) for released builds and duality-mem at its own version', () => {
  const src = mkdtempSync(join(tmpdir(), 'manifest-'));
  mkdirSync(join(src, 'hf/v2'), { recursive: true });
  for (const f of ['duality.onnx', 'duality-meta.json']) writeFileSync(join(src, 'hf/v2', f), 'x'.repeat(7));
  for (const f of ['duality-mem.onnx', 'duality-mem-meta.json', 'deux.onnx', 'deux-meta.json', 'sw.onnx', 'sw-meta.json', 'drums.onnx', 'guitar.onnx', 'guitar-meta.json', 'compat-mdx.onnx', 'compat-vocals.onnx']) writeFileSync(join(src, f), 'y'.repeat(3));
  writeFileSync(join(src, 'hf/v2', 'roformer.onnx'), 'r'); writeFileSync(join(src, 'hf/v2', 'roformer-meta.json'), 'r');
  mkdirSync(join(src, 'hf/v1'), { recursive: true });
  writeFileSync(join(src, 'hf/v1', 'kara2.onnx'), 'a'); writeFileSync(join(src, 'hf/v1', 'kara2-meta.json'), 'a');
  writeFileSync(join(src, 'hf/v1', 'kim2.onnx'), 'k'); writeFileSync(join(src, 'hf/v1', 'kim2-meta.json'), 'k');
  const r = spawnSync('node', ['scripts/model-manifest.mjs', 'duality-mem=3', 'deux=2', 'sw=1', 'drums=1', 'guitar=1', 'compat=2'], { encoding: 'utf8', env: { ...process.env, MODELS_OUT: src } });
  expect(r.status, r.stderr).toBe(0);
  const m = JSON.parse(readFileSync(join(src, 'hf/manifest.json'), 'utf8'));
  expect(m.format).toBe(2);
  expect(m.models.duality).toEqual({ version: 2, files: { 'duality.onnx': 7, 'duality-meta.json': 7 } });
  expect(m.models['duality-mem']).toEqual({ version: 3, files: { 'duality-mem.onnx': 3, 'duality-mem-meta.json': 3 } });
  expect(m.models.kara2).toEqual({ version: 1, files: { 'kara2.onnx': 1, 'kara2-meta.json': 1 } }); // live v1 entry older builds read
  expect(readFileSync(join(src, 'hf/v2/duality.onnx'), 'utf8')).toBe('xxxxxxx'); // untouched
});
