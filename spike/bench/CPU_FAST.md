# Fast model on the CPU (wasm)

Measured on one Apple M1 (4 performance and 4 efficiency cores, 8 GB) in Chrome 159 with onnxruntime-web 1.30.0. An M1 is faster than many computers without a usable GPU. Nothing here says how another machine performs.

## Verdict

Live Separate on the CPU can work at 4 threads, the best count measured, if the delay is longer. In a 60 s run paced in real time, next to a playing 1080p30 video, no step took longer than its block and no video frame was dropped. That video was a local clip on a stand-in page, not YouTube, and the run did not go through the audio worklet. Preload runs at 1 or 4 threads.

"Today's path" runs MDX and Spleeter in every step. Spleeter only makes the Karaoke mask (`src/ml/pipeline.ts`), and no flag turns it off. "MDX+FFT" is what a CPU path that skips Karaoke would cost.

| | 1 thread | 4 threads (best) |
|---|---|---|
| Live Separate, today's path | Too slow. Each step takes 2.3 times its block, so no delay helps. | Works with a longer delay: 2.46 s minimum. 3.58 s with T=96. |
| Live Separate, MDX+FFT | Too slow (1.8 times the block). | Works with a longer delay: 2.27 s minimum. |
| Preload, today's path | Runs. About 9 min for a 4 min song. | Runs. About 2.7 min for a 4 min song. |
| Preload, MDX+FFT | Runs. About 7.5 min. | Runs. About 2.1 min. |

- Headroom is small. With the video playing, today's path took 0.72 of its block at p50, and the slowest T=64 step took 0.83 of it (648 ms of 778, first run). 1 thread does not keep up.
- Use 2.46 s as the minimum for today's path, not the 2.27 s the planner picks at a 3 s limit. `planMdx` is fed the MDX+FFT time only (412 ms), so it allows 618 ms per step, while 2.46 s allows 807 ms for today's full step (538 ms). The slowest paced steps today, 603 and 648 ms in two runs, were just under and over 618 ms.
- Threads already work in the shipped extension. With the current manifest, the ML iframe inside YouTube ran 4 wasm threads at 1060 ms per T=128 step, against 3531 ms on 1 thread. No COOP or COEP keys and no offscreen document are needed. `crossOriginIsolated` is false there, so Chrome is allowing shared memory on an extension page without isolation. The [Chrome doc](https://developer.chrome.com/docs/extensions/develop/concepts/cross-origin-isolation) does not describe that, so a later Chrome could remove it.
- The manifest keys do not isolate the iframe (the same doc says so). They do isolate an offscreen document, which is the documented route if the iframe stops working. Audio then has to travel: 27 ms per T=128 step by `runtime.sendMessage` with base64. A `BroadcastChannel` from the iframe also reached the offscreen document, but its speed was not measured.
- 8 threads are slower than 4. 4 threads is the best measured.
- The Preload minutes are the real-time factor times 240 s. No Preload was run end to end.

What shipping it would take (from reading code, not run):

- The worker accepts only WebGPU and packs fp16 models. A CPU path needs the fp32 files (29.7 MB MDX, 39.3 MB Spleeter) and the `wasm` execution provider.
- The default segment keeps a 213 ms warm-up gate. `ml-worker.ts` sends no geometry when the plan is T=64, so a CPU step of about 400 ms would be refused even where the planner allows it.
- `planMdx` times MDX and FFT only. At 2 threads and at 8 threads it picks T=64 for a 3 s limit although today's path does not fit its block. It would have to include Spleeter.
- A slack longer than the block (T=64 at the 2.46 s minimum) was not tried in the worklet.

## Live load, paced

4 threads, one step per block on a fixed clock, about 60 s per cell, in the extension iframe on a stand-in `youtube.com` watch page. The page played a looping 1920x1080 30 fps H.264 clip, muted, in a 1280x720 player. The model input was MUSDB7 mixes, not the page's audio.

| cell | block ms | steps | step ms p50 / p90 / max | steps over block | video frames dropped / total | load avg before / after |
|---|---|---|---|---|---|---|
| video only, before | - | - | - | - | 0 / 1789 | 1.4 / 1.9 |
| T=64, today's path | 778 | 78 | 560 / 574 / 603 | 0 | 0 / 1803 | 1.9 / 3.2 |
| T=64, MDX+FFT | 778 | 78 | 448 / 450 / 452 | 0 | 0 / 1790 | 3.1 / 3.9 |
| T=96, today's path | 1149 | 53 | 825 / 836 / 840 | 0 | 0 / 1805 | 3.4 / 4.0 |
| T=96, MDX+FFT | 1149 | 53 | 645 / 647 / 656 | 0 | 0 / 1803 | 3.6 / 3.7 |
| video only, after | - | - | - | - | 0 / 1803 | 3.2 / 1.9 |

- An earlier run, cut short by a bug in the bench, gave the same T=64 results: today's path 566 / 579 / 648 ms and MDX+FFT 442 / 445 / 455 ms, no late step, no dropped frame. T=96 ran once.
- Today's path was about 6% slower at p50 than the unpaced T=64 cell below (560 against 528 ms). The two runs differ in pacing, video and page, so the cause is not known.
- Real YouTube was tried twice. Both times playback stopped with "Something went wrong" during the first window, before any inference, so no number comes from it. A real watch page uses another codec and runs its own scripts, so it can cost more CPU than the stand-in.
- Not measured: runs longer than a few minutes (heat), a visible 4K video, battery or low power mode.

## Setup

- fp32 MDX r4 (`66f1319c`) and fp32 Spleeter (`00c27e22`) on wasm. The fp32 Spleeter has the same inputs and outputs as the shipped fp16 one, and the weights differ by at most 0.04% of each tensor's largest value.
- The app's own `MlPipeline` in a Worker, fed 340 s of MUSDB7 mixes (5 clips) in a loop. WebGPU times include reading the output back.
- Plain `onnxruntime-web/wasm` bundle (SIMD build), `graphOptimizationLevel: all`, `T` fixed per session. The bench page sends COOP and COEP headers.
- Each cell: a new Chrome with a throwaway profile, 3 warm-up steps, 20 timed steps.
- A real-time factor is step time divided by new audio per step (half a segment).
- Peak RSS is sampled every 0.5 s. It does not show GPU memory.
- Each run waited for a load average below 2.5. The load then rose from the bench itself, up to 16 in the 8-thread cells. Why 8 threads push it that high was not checked.
- The wasm 4 and 8 thread cells, the bundle cell and native ORT come from a second run. The first run agreed within 1% at 4 threads and 3% at 8. Every other cell ran once.
- Native ORT timing ran right after the browser cells, at load 11. It still gave 0.26 to 0.27, close to the older 0.28 to 0.32.

## Rerun

From the repo root, after `bun install`, with ffmpeg, Chrome, the two model sets in `public/ml` and `models-out`, and `spike/node_modules`. About 3 min:

```sh
node spike/bench/cpu_fast.mjs --sets wasm,webgpu,fp16,native --threads 4 && bun spike/bench/cpu_fast_report.ts
```

The paced live run takes about 7 min. Drop `--local` to use real YouTube:

```sh
node spike/bench/cpu_fast.mjs --sets none --out spike/bench/results/prep.json && node spike/bench/cpu_fast_probe.mjs --paced --local
```

A run replaces only the cells it ran in `cpu_fast_results.json`. For 1 thread add a run with `--sets wasm --threads 1` (about 6 min). The extension probe runs after it: `node spike/bench/cpu_fast_probe.mjs` (needs network). The fp32 MDX comes from `progress/All-Mixer/teacher-distill-results/mdx_r4` or `.cache/models/compat-mdx-v3.onnx`.

## Tables

### Real-time factor, p50: today's path / MDX+FFT only

| backend | T=64 (0.78 s) | T=96 (1.15 s) | T=128 (1.52 s) | T=256 (3.01 s) |
|---|---|---|---|---|
| WebGPU fp32 | 0.38 / 0.16 | 0.39 / 0.16 | 0.38 / 0.16 | 0.38 / 0.16 |
| WebGPU fp16 (shipped) | 0.26 / 0.12 | 0.27 / 0.12 | 0.27 / 0.12 | 0.26 / 0.12 |
| wasm 1 thread | 2.26 / 1.83 | 2.29 / 1.85 | 2.32 / 1.88 | 2.36 / 1.91 |
| wasm 2 threads | 1.20 / 0.96 | 1.22 / 0.98 | 1.23 / 0.98 | 1.25 / 1.00 |
| wasm 4 threads | 0.68 / 0.52 | 0.68 / 0.53 | 0.68 / 0.53 | 0.69 / 0.54 |
| wasm 8 threads | 1.01 / 0.72 | 0.97 / 0.67 | 0.96 / 0.65 | 0.88 / 0.58 |

### Step time, ms, p50 (p90): today's path / MDX+FFT only

| backend | T=64 (0.78 s) | T=96 (1.15 s) | T=128 (1.52 s) | T=256 (3.01 s) |
|---|---|---|---|---|
| WebGPU fp32 | 298 (306) / 123 (128) | 443 (455) / 185 (193) | 578 (601) / 246 (251) | 1144 (1160) / 488 (495) |
| WebGPU fp16 (shipped) | 203 (215) / 90 (92) | 307 (313) / 135 (140) | 410 (430) / 181 (189) | 795 (813) / 361 (370) |
| wasm 1 thread | 1757 (1803) / 1420 (1429) | 2628 (2676) / 2129 (2148) | 3531 (3575) / 2862 (2883) | 7100 (7136) / 5757 (5785) |
| wasm 2 threads | 934 (956) / 746 (747) | 1407 (1428) / 1125 (1127) | 1864 (1886) / 1491 (1491) | 3752 (3775) / 3005 (3007) |
| wasm 4 threads | 528 (538) / 406 (412) | 783 (791) / 606 (612) | 1041 (1055) / 810 (814) | 2079 (2093) / 1623 (1630) |
| wasm 8 threads | 785 (820) / 556 (586) | 1117 (1132) / 770 (795) | 1457 (1508) / 995 (1029) | 2642 (2694) / 1755 (1789) |

### Parts of one step at T=128, ms p50

| backend | MDX model | MDX STFT+iSTFT | Spleeter model | Spleeter STFT + karaoke DSP (rest) | FFT share (STFT+iSTFT / total) |
|---|---|---|---|---|---|
| WebGPU fp32 | 210 | 37 | 286 | 46 | 6.4 % |
| WebGPU fp16 (shipped) | 151 | 31 | 185 | 41 | 7.5 % |
| wasm 1 thread | 2846 | 16 | 644 | 25 | 0.4 % |
| wasm 2 threads | 1474 | 16 | 348 | 25 | 0.9 % |
| wasm 4 threads | 794 | 17 | 202 | 26 | 1.6 % |
| wasm 8 threads | 964 | 28 | 424 | 42 | 1.9 % |

### Peak RSS and session load, T=128

| backend | renderer MB | GPU process MB | MDX session ms | Spleeter session ms | steps | load avg before / after |
|---|---|---|---|---|---|---|
| WebGPU fp32 | 815 | 148 | 478 | 70 | 20 | 1.9 / 2.4 |
| WebGPU fp16 (shipped) | 956 | 161 | 461 | 69 | 20 | 2.4 / 2.9 |
| wasm 1 thread | 918 | 89 | 186 | 54 | 20 | 1.9 / 1.9 |
| wasm 2 threads | 812 | 90 | 191 | 59 | 20 | 2.4 / 2.6 |
| wasm 4 threads | 991 | 90 | 193 | 46 | 20 | 3.6 / 3.9 |
| wasm 8 threads | 944 | 93 | 215 | 43 | 20 | 11.4 / 16.2 |

wasm EP of the `/webgpu` bundle, 4 threads, T=128: total p50 1059 ms (plain `/wasm` bundle: 1041 ms).

### Output match on the same input (max absolute difference / SDR dB)

| T | model | wasm vs native fp32 | wasm vs webgpu | webgpu vs native fp32 | wasm vs fp16 | fp16 vs native fp32 |
|---|---|---|---|---|---|---|
| 64 | mdx | 2.0e-4 / 123 | 1.3e-4 / 121 | 1.7e-4 / 120 | 3.5e+0 / 39 | 3.5e+0 / 39 |
| 64 | spleeter | 8.0e-5 / 129 | 1.0e-4 / 126 | 1.2e-4 / 126 | 1.6e+0 / 45 | 1.6e+0 / 45 |
| 128 | mdx | 1.4e-4 / 125 | 2.1e-4 / 120 | 1.6e-4 / 120 | 3.8e+0 / 40 | 3.8e+0 / 40 |
| 128 | spleeter | 8.0e-5 / 129 | 1.0e-4 / 126 | 1.2e-4 / 126 | 1.6e+0 / 45 | 1.6e+0 / 45 |

### Native ORT CPU fp32, MDX model only (no FFT, no Spleeter)

| T | p50 ms | p90 ms | RTF p50 | ORT | load avg |
|---|---|---|---|---|---|
| 64 | 202 | 203 | 0.26 | 1.31.0 | 12.0 |
| 128 | 404 | 406 | 0.27 | 1.31.0 | 10.9 |

### Planner (`planMdx`, fed the measured p90 of MDX+FFT at T=64)

The default segment's warm-up gate is 213 ms.

| threads | delay limit | planned T | real delay s | block ms | step p90, today's path | fits | step p90, MDX+FFT | fits |
|---|---|---|---|---|---|---|---|---|
| 1 | 2 s | none | - | - | - | - | - | - |
| 1 | 3 s | none | - | - | - | - | - | - |
| 1 | 4 s | 64 | 3.80 | 778 | 1803 | no | 1429 | no |
| 2 | 2 s | none | - | - | - | - | - | - |
| 2 | 3 s | 64 | 2.77 | 778 | 956 | no | 747 | yes |
| 2 | 4 s | 64 | 2.77 | 778 | 956 | no | 747 | yes |
| 4 | 2 s | none | - | - | - | - | - | - |
| 4 | 3 s | 64 | 2.27 | 778 | 538 | yes | 412 | yes |
| 4 | 4 s | 96 | 3.32 | 1149 | 791 | yes | 612 | yes |
| 8 | 2 s | none | - | - | - | - | - | - |
| 8 | 3 s | 64 | 2.53 | 778 | 820 | no | 586 | yes |
| 8 | 4 s | 96 | 3.72 | 1149 | 1132 | yes | 795 | yes |

### Smallest delay per segment: step shorter than its block, slack 1.5 x measured p90

| threads | path | T=64 | T=96 | T=128 | T=256 |
|---|---|---|---|---|---|
| 1 | today | never (step > block) | never (step > block) | never (step > block) | never (step > block) |
| 1 | MDX+FFT | never (step > block) | never (step > block) | never (step > block) | never (step > block) |
| 2 | today | never (step > block) | never (step > block) | never (step > block) | never (step > block) |
| 2 | MDX+FFT | 2.77 s | 4.09 s | 5.38 s | never (step > block) |
| 4 | today | 2.46 s | 3.58 s | 4.72 s | 9.25 s |
| 4 | MDX+FFT | 2.27 s | 3.31 s | 4.36 s | 8.56 s |
| 8 | today | never (step > block) | 4.09 s | 5.40 s | 10.15 s |
| 8 | MDX+FFT | 2.53 s | 3.59 s | 4.68 s | 8.79 s |

### Extension probe, Chrome 159.0.8154.113

| manifest | context | crossOriginIsolated | typeof SharedArrayBuffer | shared Memory created | posted to worker | 4-thread T=128 step p50 / p90 ms |
|---|---|---|---|---|---|---|
| shipped settings | YouTube iframe | false | function | ok (SharedArrayBuffer) | ok (worker write seen) | 1060 / 1070 |
| shipped settings | offscreen | false | function | ok (SharedArrayBuffer) | ok (worker write seen) | 1091 / 1166 |
| coep-coop keys | YouTube iframe | false | function | ok (SharedArrayBuffer) | ok (worker write seen) | 1051 / 1068 |
| coep-coop keys | offscreen | true | function | ok (SharedArrayBuffer) | ok (worker write seen) | 1037 / 1053 |

| manifest | block samples | round trips | p50 ms | p90 ms | BroadcastChannel iframe to offscreen |
|---|---|---|---|---|---|
| shipped settings | 67072 | 20 | 26.4 | 27.6 | reaches |
| coep-coop keys | 67072 | 20 | 27.4 | 28.8 | reaches |

Run of 2026-12-30T11:25:09.017Z: Apple M1, 8 cores, 8 GB, Chrome 159.0.8154.113, onnxruntime-web 1.30.0, 340 s of audio.

Model sha256: mdx32.onnx `66f1319cbcca4e1a`, spl32.onnx `00c27e22fa01bc41`, mdx16.onnx `f7458b98cf5dc200`, spl16.onnx `75af77bb97da4a25`.
