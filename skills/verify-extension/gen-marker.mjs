if (process.argv.includes('--help') || process.argv.includes('-h')) { console.log(`${(await import('node:fs')).readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).slice(0, 6).join('\n')}`); process.exit(0); }
// node gen-marker.mjs <out.mp4> [seconds=600]
// Picture: 14 bits (LSB first) of frame number at 25 fps, white 16x16 block at x=b*20+4,y=4 on black (320x180). time = n/25.
// Audio: 48 kHz mono, a 140 ms two-tone burst every 0.5 s at t=0.5k. Symbol s=k mod 144: tone A=500+150*(s%12) Hz, tone B=2600+170*floor(s/12) Hz.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const out = process.argv[2]; const dur = Number(process.argv[3] ?? 600);
const SR = 48000, N = Math.round(dur * SR); const pcm = new Int16Array(N);
for (let k = 0; k * 0.5 < dur - 0.2; k++) {
  const s = k % 144, fa = 500 + 150 * (s % 12), fb = 2600 + 170 * Math.floor(s / 12), n0 = Math.round(k * 0.5 * SR), L = Math.round(0.14 * SR);
  for (let i = 0; i < L && n0 + i < N; i++) { const env = Math.min(1, i / 480, (L - i) / 480); pcm[n0 + i] = Math.round(8000 * env * (Math.sin(2 * Math.PI * fa * i / SR) + Math.sin(2 * Math.PI * fb * i / SR))); }
}
fs.writeFileSync(out + '.pcm', Buffer.from(pcm.buffer));
const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', '320x180', '-r', '25', '-i', '-', '-f', 's16le', '-ar', '48000', '-ac', '1', '-i', out + '.pcm',
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '25', '-crf', '18', '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart', out], { stdio: ['pipe', 'inherit', 'inherit'] });
const frame = Buffer.alloc(320 * 180);
for (let n = 0; n < dur * 25; n++) {
  frame.fill(0);
  for (let b = 0; b < 14; b++) if (n >> b & 1) for (let y = 4; y < 20; y++) frame.fill(255, y * 320 + b * 20 + 4, y * 320 + b * 20 + 20);
  if (!ff.stdin.write(frame)) await new Promise((r) => ff.stdin.once('drain', r));
}
ff.stdin.end(); await new Promise((r) => ff.on('close', r)); fs.unlinkSync(out + '.pcm');
