import { resolve } from 'node:path';

// Build target shared by every vite config.
export const outDir = resolve(import.meta.dirname, 'dist');
export const buildTarget = 'chrome120';
