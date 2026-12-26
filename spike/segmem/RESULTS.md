# Segment-memory spike results

Verdict: see the table; a delta whose 95% CI contains 0 is no measurable difference.

## Setup
- Model: Duality teacher `duality_v1.ckpt` (spike/duality_ft/duality_torch.py), torch fp32, device mps. No r1 (fine-tuned) checkpoint exists, so nothing here says how memory behaves on a fine-tuned model.
- Geometry as eval_duality.py: 175 frames, block 67456, overlap 8832, chunk 76734 samples; chunking and crossfade as the app port (same `stream`), so numbers compare with earlier Duality evals.
- Data: 49 MUSDB18-HQ test songs, 30 s windows (spike/finetune/eval_set.json); silent-vocal songs skipped. SDR code and `ci()` (2000 paired bootstrap resamples, seed 0) from spike/finetune/eval_kara2_ft.py. Delta = mean of per-song (mode - A) with 95% CI.

## Results (vocal SDR, dB)
| mode | SDR mean | SDR median | delta vs A [95% CI] | step cost per chunk (median ms, device / GFLOP, cpu count) |
|---|---|---|---|---|
| A baseline | 12.202 | 12.843 | ref | 1066 ms (n=37, range 1005-1224) / 598 GFLOP |
| B look-back 0.5 s | 12.601 | 13.177 | +0.399 [+0.304, +0.505] | 1461 ms (n=37, range 1282-3542) / 777 GFLOP |
| C look-back 1.0 s | 12.743 | 13.264 | +0.541 [+0.407, +0.680] | 1583 ms (n=37, range 1509-3661) / 960 GFLOP |
| D segment memory | 12.787 | 13.439 | +0.585 [+0.457, +0.723] | 1206 ms (n=37, range 1029-1507) / 661 GFLOP |

## Parity
D with an empty cache vs A, same real chunk, fp32, device mps: max abs diff 0.0e+00 (cache=None 0.0e+00, empty tensor 0.0e+00); threshold 1e-04: PASS.

## Mode D cache
- Per time-transformer layer, the layer-input hidden states of the previous chunk's first Lc = 153 frames (the frames before current frame 0, which is previous-chunk sample 67456 = frame 152.96). Keys and values come from [cache | current]; RoPE uses relative positions, continuing from the cache.
- The cache is 17 samples (0.039 frame) misaligned: cache frame 152 sits at 67032 while the ideal frame 153 is at 67473.
- Extra memory: 84.6 MB (measured); formula = layers x bands x Lc x dim x 4 bytes = 6 x 60 x 153 x 384 x 4 B = 84.6 MB.

## Notes
- planRof in the app with the current MARGIN 1.3 gives 166 frames / block 63488, not 175. The spike keeps 175 to stay comparable; the geometry gap is untested here.
- Timing: one run per mode, bench.py times the model step only (device synced, first 3 chunks dropped as warmup, first 2 songs, songs reset between). The machine was not idle (other jobs running, load average ~9-10 on 8 cores at start, not controlled), so ms are noisy and modes ran in sequence, not interleaved; read ratios, not absolutes. GFLOP is counted on cpu with torch FlopCounterMode for a steady-state chunk (D: the call with a cache).

## ONNX export of mode D (stage 1, feat/segment-memory-proto)

`export_segmem.py` (dynamo, opset 18, then `to_fp16.py` keep_io_types; same patches as the shipped Duality: eps 1e-9 RMSNorm, fp32 attention scores) writes `models-out/segmem/duality_segmem_{fp32,fp16}.onnx` (gitignored; 917 / 460 MB).
Contract: inputs `x [1,T,7916]`, `keep [1] int64`, `cache_0..5 [60,Lc,384]`; outputs `masks [1,T,7916]`, `cache_out_0..5 [60,keep,384]`. T 16..1100, Lc 0..1084 dynamic (Lc = 0 is the empty cache and exports fine), all I/O float32 also in the fp16 file. `keep = ceil(block / 441)`.
App chaining (src/ml/roformer.ts): the next chunk starts `block` samples after the previous one, so the cache is the previous chunk's first `ceil(block/441)` frames (those before the new chunk's frame 0), as in the spike (153 at the 175-frame plan; 144 at 166 frames).
Geometry: planRof(3 s, baseMs 701.8 = the M1 step at 112 frames) = 166 frames / block 63488 / overlap 8832; it varies with the delay slider (4 s: 221, 5 s: 276).

`parity_onnx.py` (CPU ORT, real MUSDB test clips, 5 to 6 chained chunks, ONNX chains its own cache, vs torch mode D):

| geometry | fp32 masks / wave max diff | fp32 SDR vs torch | fp16 masks / wave max diff | fp16 SDR vs torch | NaN/Inf |
|---|---|---|---|---|---|
| 166 fr, AM Contra, 6 chunks | 1.8e-05 / 1.5e-07 | 128.6 dB | 0.37 / 1.2e-03 | 56.5 dB | 0 |
| 166 fr, Arise, 5 chunks | 5.0e-05 / 2.8e-07 | 126.7 dB | 0.24 / 2.4e-03 | 51.6 dB | 0 |
| 276 fr, AM Contra, 5 chunks | 2.3e-05 / 2.1e-07 | 128.5 dB | 0.59 / 2.6e-03 | 52.0 dB | 0 |

Empty cache (Lc = 0): new fp32 vs today's fp32 export, masks max diff 0.0; vs torch plain 1.3e-05 to 2.3e-05; new fp16 vs today's fp32 mean 5e-4, max 0.14 to 0.23 (fp16 rounding).

## App prototype (M1 WebGPU)

Question: does mode D (cached) beat today's Duality at the geometry the app plans for a 3 s delay, and does it fit the M1 WebGPU step budget?

Geometry. `planRof(3 s, baseMs)` in src/ml/rof-plan.ts gives 166 frames, keep = ceil(block / 441) = 144. The block depends on the baseMs input: 63488 at baseMs 701.8 (the M1 step at 112 frames, used for the SDR run and the parity table above), 63360 at baseMs 704 (the p90 of the timing run below). Both give keep 144. Eval and bench scripts use 63488.

SDR, app-faithful streaming (166 frames, block 63488, overlap 8832, cache 144 frames), torch fp32, device mps, 30 s windows, 49 MUSDB18-HQ test songs, one run (spike/segmem/results/app3s.json, app3s.log):

| mode | SDR mean | SDR median |
|---|---|---|
| today (A) | 12.308 | 12.806 |
| cached (D) | 12.801 | 13.425 |

Paired delta +0.493 dB, 95% CI [+0.369, +0.628] (bootstrap, 2000 resamples, seed 0; t interval [+0.354, +0.631]). Cached wins on 43 songs and loses on 6. 0 NaN or Inf.

WebGPU step time, ORT-web 1.30.0, Chrome via Playwright, fp16 models, interleaved A B A B, n = 36 per side, one page launch, load average 1.32 at the start. Time is `session.run` plus the masks read back to the CPU.

| frames | today p50 / p95 (ms) | cached p50 / p95 (ms) |
|---|---|---|
| T = 166 (3 s plan) | 1046 / 1070 | 1214 / 1239 |
| T = 112 | 700 / 704 | 806 / 812 |

Cached is about 16% slower at both sizes (1214 / 1046 = 1.16 and 806 / 700 = 1.15). No profile was taken, so the limiter is not named.

Plan fit. With today's baseMs 704, the 3 s plan has a warm-up gate of 1045 ms. Today's T = 166 p90 is 1062 ms, already over it. With the cached p90 baseMs 811, `planRof` returns null for every delay from 3 s to 7 s, so on this M1 the app would refuse cached Duality. With the cached p50 baseMs 806 it still returns null from 3 s to 6 s and plans 362 frames at 7 s. Plan gate values come from running `planRof` on those baseMs inputs; they are not in a result file.

WebGPU fp16 accuracy, 6 chained real chunks (T = 166), against torch fp32 on the same inputs: today vs torch mode A 49.26 dB, cached vs torch mode D 47.17 dB. Largest mask difference over the chunks: 0.28 today, 0.77 cached. 0 NaN or Inf. The functional smoke (6 chained steps, GPU-buffer cache fed back, max mask diff 0.40 against CPU fp16) passed.

Rerun (from the repo root, with `.venv`):
- SDR: `.venv/bin/python spike/segmem/eval_segmem.py --app --device mps --out spike/segmem/results/app3s.json`
- Smoke: `.venv/bin/python -I spike/segmem/web_smoke_dump.py <dir> --chunks 6`, then `node spike/segmem/web_smoke.mjs <dir>`
- Bench: `.venv/bin/python -I spike/segmem/web_bench_ref.py ref <dir>`, then `node spike/segmem/web_bench.mjs <dir> 36`, then `.venv/bin/python -I spike/segmem/web_bench_ref.py eval <dir>`

Caveats:
- Timing is one page launch, so launch-to-launch variance is not measured.
- SDR uses 30 s windows, not full songs.
- The live extension run has not been done.
- The model is the Duality teacher; no fine-tuned checkpoint exists.

### Option A: K/V cache

The cache holds each time-transformer layer's keys and values instead of its layer input. Model: `models-out/segmem/duality_segmemkv_{fp32,fp16}.onnx` (`export_segmem.py`, commit 48c8a3d). Inputs `x`, `keep`, `cache_k_i` / `cache_v_i [60, Lc, 512]` for the 6 layers; outputs `masks`, `cache_k_out_i` / `cache_v_out_i [60, keep, 512]`. Cache I/O is fp16 in both files. Cache size at keep 144: 6 layers x 2 x 60 x 144 x 512 x 2 B = 106 MB.

Why it is exact. Norm and `to_qkv` act on each frame alone, so K and V of a cached frame do not depend on the frames around it. K is cached before RoPE. At run time the model applies RoPE to all K at positions 0..Lc+T-1 and to the queries at positions Lc..Lc+T-1 (queries offset by Lc), which is what mode D does when it recomputes the cached frames from layer inputs. So the output equals mode D, and the layer-input model, up to rounding. The saving: the cached frames skip norm, `to_qkv` and their own attention rows.

Parity (`parity_onnx.py`, CPU ORT, real MUSDB test clips, chained cache, vs torch mode D):

| geometry | fp32 mask max diff | fp32 SDR | fp16 mask max diff | fp16 SDR | NaN/Inf |
|---|---|---|---|---|---|
| 166 frames | 1.8e-05 | 128.6 dB | 0.37 | 56.5 dB | 0 |
| 276 frames | 1.9e-05 | 128.8 dB | 0.40 | 53.3 dB | 0 |

Empty cache (Lc = 0) vs today's export: max diff 0.0. Largest K/V value 19.36 in absolute terms, inside the fp16 range, so the fp16 cache does not overflow. Wave SDR was not rerun for this model: the fp32 output equals mode D (1e-5 on masks), so the 49-song result above (+0.493 dB at the 3 s plan) stands.

WebGPU timing, ORT-web 1.30.0, Chrome via Playwright, Apple M1, fp16 models, today (`models-out/segmem/old/duality_fp16.onnx`) and K/V cached interleaved step by step, 36 timed steps per side after 4 warm-up steps, 5 separate page launches. Time is `session.run` plus the masks read back to the CPU. Machine: load average (1 min) 1.27 to 1.96 at each launch start and 1.61 to 2.38 at the end; no user process above 18% CPU (the top ones were system services and this agent). The raw numbers are the median over the 5 runs; the spread of the per-run p50 is in the last column.

| frames | side | p50 (ms) | p90 (ms) | p95 (ms) | per-run p50 range (ms) |
|---|---|---|---|---|---|
| T = 166 (3 s plan, keep 144) | today | 1043.7 | 1048.2 | 1049.5 | 1043 to 1045 |
| T = 166 | K/V cached | 1134.5 | 1143.0 | 1147.8 | 1130 to 1137 |
| T = 112 (keep 90) | today | 700.5 | 702.5 | 703.1 | 700 to 701 |
| T = 112 | K/V cached | 756.1 | 759.4 | 760.2 | 755 to 757 |

Per-run ratio of cached p50 to today: 1.083 to 1.089 at T = 166, 1.079 to 1.080 at T = 112. K/V cached is about 8% slower than today, not faster, and the run-to-run spread (under 1%) is far smaller than the gap. This replaces the "16% slower" figure for the layer-input model above, measured at load average 1.3 with a different model. No profile was taken, so the limiter is not named; the cache feed (2 x 6 GPU buffers in, same out) and the extra attention keys are the likely cost, unverified.

Plan fit at 3 s (`planRof` in src/ml/rof-plan.ts run with bun, baseMs = the p90 of the 112-frame step as in ml-worker.ts:338-342):
- Largest baseMs that still returns a plan at 3 s: 742.4 ms (162 frames, block 61696).
- K/V cached baseMs 759.4: `planRof` returns null at 3 s. DOES NOT FIT.
- Smallest delay that fits it: 3.51 s (10 ms scan), so the 1 s slider gives 4 s (187 frames).
- Today at baseMs 702.5 fits at 3 s.
The cached model misses the 3 s budget by 17 ms of baseMs (2.3%). Plan numbers come from running `planRof`, not from a result file.

WebGPU accuracy and NaN: 6 chained real chunks at T = 166 against torch fp32 on the same inputs. Largest mask difference per chunk 0.171, 0.369, 0.573, 0.288, 0.766, 0.262; SDR vs torch mode D 47.17 dB (today vs torch mode A 49.26 dB). 0 NaN or Inf in all 5 launches. These masks are the K/V model's own (gD files written by `web_bench.mjs` at the K/V run, checked by timestamp). They are bit-identical to the masks of the earlier layer-input run: both graphs run the same fp16 norm, `to_qkv` and attention kernels on the same inputs, and the K/V cache stores exactly the fp16 values the layer-input model recomputes, so identical output is expected.

Rerun (repo root, with `.venv`; `<dir>` is a scratch dir):
- `.venv/bin/python -I spike/segmem/web_bench_ref.py ref <dir>`
- `node spike/segmem/web_bench.mjs <dir> 36` (one page launch; repeat with a fresh launch per run and copy `<dir>/web_bench_result.json`; `LAYERIN=1` also times the layer-input model)
- `.venv/bin/python -I spike/segmem/web_bench_ref.py eval <dir>`
- Parity: `.venv/bin/python -I spike/segmem/parity_onnx.py --dir models-out/segmem --frames 166 --chunks 6`. Smoke: `web_smoke_dump.py <dir> --chunks 6`, then `node spike/segmem/web_smoke_kv.mjs <dir>`.

## K/V export, profile, ablation and live check (stages 1 to 3)

All timings: ORT-web 1.30.0, Chrome via Playwright, Apple M1, fp16 models, T = 112 frames (keep 90), 36 timed steps per launch (24 in the ablation), one fresh page launch per row, machine not idle (load average 1.8 to 4.6, noted per run). Read ratios and the spread, not single values.

### Stage 1: 12-tensor K/V contract (commit 41fc145)
- The TS stream uses the K/V contract: `cache_k_i` / `cache_v_i`, float16, `[60, L, 512]`, i = 0..5 (12 tensors).
- One-command export: `.venv/bin/python -I spike/segmem/export_segmem.py --out DIR`, now ending with `onnx.checker`. The old fp16 file failed the checker (Cast nodes not in topological order); `topo_sort` fixes it.
- Parity, fp32 ONNX vs torch mode D: masks max diff 1.8e-05 (1.79e-05 worst chunk), wave 1.49e-07.

### Stage 2: why cached is slower (profile)
Files: `bench_prof.mjs`, `prof_sum.py`, `node_diff.py`.
- Model-only p90, today vs cached, 5 launches: today 703 to 711 (median 704), cached 760 to 771 (median 761).
- Node count, cached minus today: +60 (Transpose +24, Reshape +15, Concat +12, Slice +7, Split +6, MatMul +6, Squeeze -16).
- Op-group profile diff, cached minus today: Concat +10.3, Transpose +7.7, MatMul +6.5, Split +3.2 ms. ORT-web 1.30.0 per-kernel profiling distorts the totals (it serialises GPU work and adds timestamp overhead), so use the diff to rank ops, not to add up to the 57 ms step gap.

### Stage 2: ablation (`bench_abl.mjs`, p50 ms, one launch per log)
| config | p50 | note |
|---|---|---|
| today (log 1 / log 2) | 723 / 731 | reference of each log |
| cached, base | 754 / 782 | log 1 / log 2 |
| cached, empty cache (Lc = 0) | 694 | log 1 |
| cached, CPU cache round trip | 852 | log 1, +98 vs 754 |
| cached, head layout | 773 | -9 vs 782, dropped (too small) |
| cached, no RoPE on cached keys | 786 | not a gain |
| cached, fast RoPE (one table per model, MatMul `rotate_half`) | 727 | -55 vs 782, kept |
| cached, fast RoPE + head layout | 729 | no gain over fast alone |

Log 2 has p90 up to 993 ms and max up to 1366 ms in several rows (load average 2.8 to 5.6), so only p50 is used here.

Final 5 launches with fast RoPE (`fin.log`, interleaved today and cached, 36 steps each):

| launch | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|
| today p90 (ms) | 760 | 702 | 702 | 703 | 702 |
| cached p90 (ms) | 740 | 705 | 709 | 707 | 705 |
| load average (1 min) | 4.6 | 3.6 | 2.5 | 1.8 | 2.0 |

Launch 1 is a load outlier for today. All cached p90 are at or below 742.4 ms, the largest baseMs that still plans 3 s (see above).

Verification of the re-export: outputs identical to `models-out` (max diff 0, fp32 and fp16, cache length 0 and 90); parity fp32 1.79e-05; fp16 mask diff unchanged vs the old file; WebGPU masks old vs new differ by 0 over 8 warm steps.

### Live check in the extension (stage 3)
- Cached Duality never played at any delay in this check: no audio from it, so underruns were not measured (the page stayed in bypass). It was played live at 5 s later: see "Cached Duality live at 5 s delay" at the end.
- `planRof` refused the plan with the flag on at 3 s (step 829 ms, then 835 ms) and at 4 s (837 ms).
- With the flag off (today's Duality) it was refused too: 849 ms and 851 ms at 3 s, the second at load 1.6.
- Cause: the live baseMs times the whole `stream.process` (JS STFT / iSTFT and input prep, src/ml/ml-worker.ts:322), and takes the p90 of 6 samples, which is the max (src/ml/ml-worker.ts:338-342, src/ml/warmup.ts:11-14). That is about 130 ms above the model-only bench (702 to 705 ms). The gate in src/ml/rof-plan.ts:96-108 (MARGIN 1.3 at :18) fails at any 3 s delay with baseMs above about 790 ms.
- So the blocker for the flag is the live step timing, not the K/V model: today's Duality fails the same gate on this machine.
- Logs (scratch): `ev/run-3s.log`, `ev/run-4s.log`, `ev-on1/run-3s.log`, `ev-off1/run-3s.log`, `live-off3.log`.

## Live stream overhead profile and cut (stages 5 to 7)

Setup: Chrome with the real extension on an Apple M1, ORT-web 1.30.0 webgpu fp16, 112 frames. The page is a local-mp4 route mock on the YouTube page, because real loads hit a captcha. Machine load was 2.5 to 4.2 during the stage 7 runs.

### Stage 5: profile (commit bf3e19b)
- Profiler: `src/ml/prof.ts`, behind `debug.mlTiming`. Driver: `spike/segmem/live_prof.mjs`, summary: `prof_live_sum.py`.
- 5 runs of 6 timed warm-up steps each, n=30 per model. Values are median / max in ms.

| part | today | cached |
|---|---|---|
| step | 816 / 852 | 807 / 835 |
| model `session.run` | 799 / 815 | 789 / 802 |
| JS total | 16 / 39 | 16 / 39 |

- JS parts, median / max ms (one set in the run summary): STFT FFT 4.5 / 5.3, STFT pack 2.8 / 8 (first step 13), mask accumulate 1.7 / 25, mask times spectrum plus overlap-add 1.9 / 14, iSTFT FFT 4.4 / 10, crossfade 0.3 / 3, input prep 0.1 / 0.3.
- Cold step 1: today 979 ms (model 933 ms), cached 906 ms (model 867 ms).

### Finding: the model dominates
- The gap to the bench (701 to 756 ms) is about 130 ms: about 100 ms of live model slowdown and about 16 ms of JS.
- No ORT option differs between the bench (`spike/segmem/web_bench.mjs:30-35`) and the live path (`src/ml/ml-worker.ts:263`). The cause of the live model slowdown is unknown.
- The max is set by a stall of about 20 ms on the first read of the fresh ORT readback buffer at warm-up step 7, in 7 of 10 runs. The p90 of 6 samples is the 6th sample, so the max decides it. GC and page fault are not told apart.

### Stage 6: JS cut (commit 0d345cd)
- Changes: fused radix-2 FFT stages (`src/ml/fft.js`), branch-free STFT windowing, mask accumulate fused into the per-frame iSTFT.
- Output identical to bf3e19b: max diff 0 for FFT sizes 512 to 4096, 7680 and 16384, and for deux, roformer, Duality (2 s and 166-frame plans) and SW. Check: `spike/segmem/stream_equiv.ts` with a deterministic fake mask and no real model.
- n=30, median / max ms, today and cached, before to after:

| part | today | cached |
|---|---|---|
| JS total | 16.2 / 37.3 to 12.5 / 32.5 | 16.4 / 37.9 to 12.4 / 33.6 |
| step | 817 / 862 to 815 / 847 | 808 / 841 to 802 / 845 |
| FFT | 4.4 to 3.0 | 4.4 to 3.0 |

- The readback stall remains. It now shows in mask times spectrum plus overlap-add, max 24.4 ms.

### Stage 7: live gate (driver `spike/segmem/live7.mjs`, `run7a.sh`)
- Base step time (baseMs): today 855 ms at 3 s and 852 ms at 4 s. Cached 861 ms at 3 s and 885 ms at 4 s.
- `planRof` refuses both variants at 3 s and at 4 s with "Separation unavailable".
- Gate limits from `spike/segmem/plan7.ts` (MARGIN 1.3): accepts baseMs up to about 750 ms at 3 s, about 770 ms at 4 s and about 790 ms at 5 s.
- Result: no live Duality playback. The model alone is over the gate.
- Contention probe (`run7c.sh`, Duality model run, n=18 per side): video playing 823.5 and 837.9 ms (median / max ms), paused 828.0 and 841.9 ms (median / max ms), the two values per side as the run reported them. Video decode does not explain the gap.

### No regression (default mdx)
- Default mdx (nFft 4096, `src/ml/mdx-plan.ts:22`), A/B of old build 473cb96 against the current build, 40 s playback: both separate live at 2.0 s delay, LEAKS 73, miss 0, slow 0 in both.
- An earlier "Warming up" stall came from the driver. Runtime.enable and Network.enable on the worklet CDP target stalled audioWorklet.addModule. Fix: send only Runtime.runIfWaitingForDebugger to worklet targets.

### Next levers (not done)
- Close the live-vs-bench model gap (about 100 ms, cause unknown).
- Avoid the readback first-touch stall.
- A faster or smaller model. JS DSP has about 12 ms left.

## Warm-up gap after merging main (CfT 159)

### Setup
HEAD is 327e21c, which merges main ed7a4f0 and the JS FFT speed-up 0d345cd. The run used Chrome for Testing 159 and `spike/segmem/live7.mjs` with DELAY=3. Each launch got a fresh browser. The machine ran on AC power with no thermal warning, and the load at launch was 1.25 to 2.13. The logs were in a session scratchpad and are not kept.

### Step timing by launch
| RELOAD | flag | n | baseMs min | baseMs median | model step median | JS median |
|---|---|---|---|---|---|---|
| 0 | today | 4 | 745 | 747 | 715.9 | 13.2 |
| 0 | cached | 5 | 756 | 758 | 720.3 | 13.2 |
| 1 | today | 3 | 766 | 771 | 738.5 | 16.0 |
| 1 | cached | 3 | 775 | 786 | 750.8 | 16.7 |

An earlier run at load 2 to 7 with RELOAD=1 gave medians of 795 ms (today) and 808 ms (cached). Machine load and the page reload explain that run, not the merge.

### planRof at 3 s
`planRof` refused the plan in 11 of 12 launches. The one launch that planned 3.0 s was a today-Duality launch at RELOAD=0. The cached model never planned 3.0 s.

### How baseMs is made
`measureSpeed` calls `measure` with skip 2 and n 6 (src/ml/ml-worker.ts:338-342, with the `measure` call at :339). `measure` runs `warmUp` on the whole `stream.process` step (src/ml/ml-worker.ts:322). `warmUp` returns the p90 (src/ml/warmup.ts:16-33, `percentile` at :11-14). For n=6 the p90 index is the sixth of six sorted samples, which is the max. `planRof` uses MARGIN 1.3 (src/ml/rof-plan.ts:18), and the gate sits in `planRof` (src/ml/rof-plan.ts:96-108).

### Where 758 comes from
Cached, RELOAD=0: the model step median of 720.3 ms, plus 13.2 ms of JS, plus about 24 ms of max-of-6 tail, gives 758 ms. The steps ramp up across the six samples. An example cached run gave 740, 727, 735, 727, 747 and 763 ms, so the slowest samples come last in both flags. The per-run model maxima were 744, 749, 741, 741 and 738 ms for cached, and 730, 732, 734, 736 and 722 ms for today.

### JS sub-stages
Median ms from the RELOAD=1 run.

| sub-stage | today | cached |
|---|---|---|
| prep | 0.3 | 0.3 |
| stft_fft | 4.0 | 5.0 |
| stft_pack | 4.5 | 5.7 |
| istft_fft | 4.3 | 3.9 |
| mask_apply_ola | 5.1 | 4.7 |
| crossfade | 0.6 | 0.6 |

### Output-identical cuts
Each cut keeps the output identical. Expected savings:

| cut | expected saving |
|---|---|
| unpack only the selected bins in analyze | about 2 ms |
| mask sum and OLA | 1 to 2 ms |
| pre-STFT the known overlap frames during session.run | about 1.7 ms |
| reuse the x and keep tensors, hoist the map | about 0.3 ms |

The total is about 5 to 6 ms. Cross-chunk pipelining does not shorten a step. Analyze, run and synth form a data dependency, and the EP is webgpu only (src/ml/ml-worker.ts:268).

### Conclusion
With JS at 0, the cached max step is still 738 to 749 ms. So 742 ms cannot be reached reliably without changing the model, the cache length, or the gate (the max-of-6 statistic and MARGIN). Those are out of scope. Today's Duality at 747 ms is within reach of the 5 to 6 ms of cuts.

## Cached Duality live at 5 s delay

### Setup
Chrome for Testing 159, RELOAD=0, delay set with the `#ml-delay` slider, default full keep. The machine was not quiet: load average 2 to 3 at run start, with other processes running.

### Plan check (s1, `spike/segmem/plan5.sh`)
10 interleaved launches, 5 per side.

| side | plan accepted | frames | block |
|---|---|---|---|
| cached | 3 of 5 | 264 to 272 | about 2.42 to 2.48 s |
| today | 5 of 5 | 264 to 272 | about 2.42 to 2.48 s |

Cached launch 1 was refused by `planRof` (baseMs 810). Cached launch 4 passed `planRof`, then failed the 5 s gate at about 2025 ms per step.

### Live play (s2, `spike/segmem/plan8.sh`, `spike/segmem/live8.mjs`)
Each run played for 160 s after READY on a 177.5 s concatenated clip of MUSDB18-HQ mixtures. Underruns come from `AudioContext.playbackStats` ([AudioPlaybackStats](https://developer.mozilla.org/en-US/docs/Web/API/AudioPlaybackStats)) read in the content script world. Chrome ran with `--mute-audio`, so underruns on a real audio device are unverified.

| side | run | misses | slow | underruns |
|---|---|---|---|---|
| cached | r1 | 0 | 0 | 0 |
| cached | r2 | 0 | 0 | 0 |
| today | r1 | 0 | 5 | 0 |
| today | r2 | 0 | 37 | 0 |

baseMs was 755 and 758 for cached (267 frames) and 735 and 734 for today (271 to 272 frames). This is n=2 per side, below the 5 the benchmark checklist asks for, on a machine that was not quiet. It is not a verdict.

### Quality (s3, `spike/segmem/results/app5s.json`, `app5s.log`)
`spike/finetune/eval_set.json`, 30 s windows from 30 s, silent vocals skipped (n=49), vocals SDR only. Both variants ran at 267 frames, block 108032 (2.449 s), keep 245, torch fp32, device mps. Command: `.venv/bin/python -I spike/segmem/eval_segmem.py --app --device mps --fr 267 --block 108032 --out spike/segmem/results/app5s.json`.

| mode | SDR mean | SDR median |
|---|---|---|
| today | 12.339 | 12.922 |
| cached | 12.979 | 13.764 |

Paired delta (cached minus today) +0.640 dB, bootstrap 95% CI [+0.452, +0.865] (2000 resamples, seed 0), t interval [+0.419, +0.860]. Cached wins on 46 songs and loses on 3. 0 NaN or Inf. At 3 s (app3s above) the delta was +0.493 dB, CI [+0.369, +0.628], 43 wins and 6 losses. The 5 s delta is larger and its interval overlaps the 3 s one. One run per setting.

## 5 s confirm runs (real output)

### Setup
Chrome for Testing 159, RELOAD=0, delay 5 s via the `#ml-delay` slider, default full keep, 177.5 s MUSDB18-HQ concatenated clip, 160 s of play after READY. Real audio output: `MUTE=0` (no `--mute-audio`, sound played out loud). 10 launches interleaved cached, today, cached, ... by `spike/segmem/seq10.sh`, which waits for the 1-min load average below 2 before each launch (load at start in the table). One launch at a time. Per-launch JSON: `spike/segmem/results/seq5s_real/L*.json` (summary by `seq10_sum.mjs`), logs next to them. Underruns are `AudioContext.playbackStats` (`underrunEvents`, `underrunDuration`), available in CfT 159, read over the play window. Step = `model_step` (today) or `model_total` (cached) of live steps after the warm-up, ms. READY ends the warm-up wait early (`READY_BREAK=1`); the other settings match `plan8.sh`.

### Per launch
| run | side | load at start | planRof | baseMs | frames | misses | slow | underruns (events, duration) | step p50 / max ms |
|---|---|---|---|---|---|---|---|---|---|
| L01 | cached | 1.86 | accepted | 745.6 | 269 | 0 | 3 | 0 (0.0 ms) | 1706 / 1993 |
| L02 | today | 1.87 | accepted | 739.8 | 270 | 0 | 4 | 0 (0.0 ms) | 1709 / 1972 |
| L03 | cached | 1.89 | accepted | 767 | 265 | 0 | 0 | 2 (10.7 ms) | 1675 / 1848 |
| L04 | today | 1.97 | accepted | 744.9 | 269 | 0 | 1 | 0 (0.0 ms) | 1702 / 2030 |
| L05 | cached | 1.37 | accepted | 777 | 264 | 0 | 0 | 0 (0.0 ms) | 1729 / 1901 |
| L06 | today | 1.92 | accepted | 745.2 | 269 | 0 | 2 | 0 (0.0 ms) | 1703 / 2048 |
| L07 | cached | 1.97 | accepted | 777.7 | 263 | 0 | 1 | 0 (0.0 ms) | 1668 / 1954 |
| L08 | today | 1.96 | accepted | 726.4 | 272 | 0 | 2 | 0 (0.0 ms) | 1679 / 2064 |
| L09 | cached | 1.98 | accepted | 746.8 | 269 | 0 | 3 | 1 (11.4 ms) | 1706 / 1945 |
| L10 | today | 1.91 | accepted | 727 | 272 | 0 | 1 | 0 (0.0 ms) | 1678 / 2073 |

### Totals per side (5 launches each)
| side | accepted | misses | slow | underrun events | underrun time | baseMs range |
|---|---|---|---|---|---|---|
| cached | 5 of 5 | 0 | 7 | 3 | 22 ms | 745.6 to 777.7 |
| today | 5 of 5 | 0 | 10 | 0 | 0 | 726.4 to 745.2 |

Load at start was 1.4 to 2.0, but the 1-min average rose to 2.4 to 3 during the runs (the Chrome run itself plus other processes), so this is quieter than the earlier runs, not idle.

### Against the earlier muted n=2 runs
- Plan: cached was accepted 3 of 5 before, now 5 of 5 (baseMs 746 to 778 against the ~790 ms limit at 5 s). Today stays 5 of 5.
- Misses: 0 on both sides, as before.
- Slow steps: cached was 0 and 0, now 3, 0, 0, 1, 3. Today was 5 and 37, now 4, 1, 2, 2, 1, so the 37 did not repeat. Slow steps are now similar on both sides (7 against 10 over 5 launches).
- Underruns: cached was 0, now 3 events in 2 of 5 launches (about 11 ms each); today still 0. With real output the cached side is not clean, but the glitches are about 11 ms each, at most 2 per 160 s. n=5 per side, so the difference between sides is small and not tested.
- Unchanged: block ~2.45 s (263 to 272 frames), step ~1.7 s p50 on both sides, no deadline misses.

## One file, two modes

Question: can the segment-memory Duality file also serve the no-memory mode (empty cache), so users download one file per model type?

Dev switch code: `src/ml/segmem.ts` (`SEGMEM_EMPTY_FLAG`), `src/ml/ml-page.ts`, `src/ml/ml-worker.ts`, `src/worklet/protocol.ts`. Driver: `ab_warmup.sh`, `ab_warmup_sum.py`.

### Weights

- Shipped `models-out/hf/v2/duality.onnx` (460,001,612 B) is the fine-tuned r1 weights (`duality_r1/best_sdr.pt`, step 1590) in the base teacher graph. 0 initializer diffs vs hf/v1; 672 of 882 initializers differ from `teacher_fp16_fixed.onnx` (max 6.55e-3).
- The earlier segmem file was exported from the teacher, so it was not a drop-in.
- Re-export, no code change: `.venv/bin/python -I spike/segmem/export_segmem.py --ckpt <path>/duality_r1/best_sdr.pt --out models-out/segmem-r1` gives `models-out/segmem-r1/duality_segmemkv_fp16.onnx`, 459,917,521 B, sha256 `021d5d963aec4d6a37db33212e231aeec6523cbdf895182a6c31b1404c803a78`.
- Against v2: 633 of 640 large tensors exactly equal, 6 time-layer `to_qkv` exact transposes, 1 exporter constant (`select_scatter_127`) with no counterpart.

### Output parity

`empty_vs_shipped.py --segmem segmem-r1/duality_segmemkv_fp16.onnx --song {0,1}`, CPU EP, MUSDB test songs 0 and 1 from 30 s, 8 chained chunks, keep=0 and a zero-length cache `[60,0,512]` f16 every step.

| Pair | Masks max diff | Waveform max diff |
|---|---|---|
| r1 segmem (empty cache) vs shipped, songs 0 and 1 | 0 | 0 (bit-exact) |
| teacher segmem vs shipped | 3.278 | vocals SDR ~25 dB |
| teacher segmem vs teacher | 0 | 0 |

The gap was weights, not graph.

### Live warm-up

Chrome for Testing 159, M1, load 1.75 to 1.99 per launch, 5 interleaved launches per cell. A = shipped hf/v2. B = r1 segmem, empty cache (dev switch `localStorage allMixer.segmemEmpty='1'`, default off). Step = median `model_total` of the warm-up records. Values are median [min-max] in ms.

| Delay | Arm | baseMs | step | Gate accepted |
|---|---|---|---|---|
| 3 s | A | 743.0 [736.7-748.0] | 706.9 [705.8-717.8] | 2/5 |
| 3 s | B | 689.5 [678.2-695.9] (n=4, the refused launch prints none) | 654.1 [650.3-655.5] | 4/5 |
| 5 s | A | 734.5 [729.2-738.2] | 709.8 [704.9-714.1] | 5/5 |
| 5 s | B | 680.1 [676.0-684.4] | 654.0 [651.9-659.8] | 5/5 |

B is about 7.5% faster and the ranges do not overlap.

### Size and memory

- File size: 459,917,521 B (r1 segmem) vs 460,001,612 B today. One file, about 84 KB smaller.
- GPU memory: not measurable (ORT WebGPU buffers are not exposed, no CDP counter, unified memory without sudo).

### Fallback design (sketch, not built)

- Switch per run with an `enabled` flag in `SegmemState` (`segmem.ts` step; the dev switch shows the path: keep 0, dispose the held cache).
- Turn memory off on gate refusal (`src/ml/rof-plan.ts:96-106` `planRof`, `src/ml/ml-worker.ts:348-351`) and on model change.
- Reset rules are already tested in `src/ml/segmem.test.ts`: seek gives Lc=0 (:114), track change or new epoch (:121), failed step (:125), delay-plan change goes cold (:134), model change goes cold (:149).
- Underruns are not detected in `src` today (only `splMisses` at `ml-worker.ts:205` and `leakReason` at `ml-worker.ts:561`), so an underrun-based off switch needs a new signal.

### Verdict

- Works as-is with the r1 re-export: yes.
- Training: not needed for the fallback (empty cache = shipped, bit-exact).
- Open: the cache SDR gain (+0.5 to +0.64 dB) was measured on teacher weights. On r1 it needs a rerun of the n=49 eval before memory is on by default.

## Memory gain on shipped r1 weights

### Setup
- Weights: shipped Duality r1, torch ckpt `/Users/sriv/Space/progress/All-Mixer/teacher-distill-results/duality_r1/best_sdr.pt`, fp32, device mps. Parity (s1 smoke, memory off, torch r1 vs shipped ONNX): AM Contra 13.7662 vs 13.7662, Al James 10.3722 vs 10.3674 (within 0.005 dB).
- Songs: `spike/finetune/eval_set.json`, 30 s windows from 30 s, 49 MUSDB18-HQ test songs, vocals SDR. Both JSONs checked: 49 songs each, both modes per song, 0 NaN or Inf.
- Geometries (app chained, memory off vs on): 3 s = 166 frames, block 63488 (planRof today); 5 s = 267 frames, block 108032.
- Stats (recomputed from the per-song values): delta = on minus off per song; 95% CI is a t interval on the 49 paired differences (df 48); one run per setting.

### 3 s (`spike/segmem/results/r1_app_3s.json`)
| mode | SDR mean | SDR median |
|---|---|---|
| off | 12.900 | 13.238 |
| on | 13.170 | 13.869 |

Paired delta +0.270 dB, 95% CI [+0.186, +0.354], median delta +0.188. On wins 48, loses 1, ties 0.

### 5 s (`spike/segmem/results/r1_app_5s.json`)
| mode | SDR mean | SDR median |
|---|---|---|
| off | 12.639 | 13.479 |
| on | 13.132 | 13.500 |

Paired delta +0.493 dB, 95% CI [+0.248, +0.739], median delta +0.277. On wins 43, loses 6, ties 0.

### Against the teacher numbers
Teacher weights gave +0.493 (3 s) and +0.640 (5 s). On r1 the 3 s gain is smaller (+0.270, CIs do not overlap) and the 5 s gain is +0.493, inside the teacher interval. Memory still helps on r1 at both delays; the 5 s interval is wide (median +0.277 is below the mean).

### Reproduce
From the worktree root (command reconstructed from the flags of `eval_segmem.py`, the run log did not record it):
```
.venv/bin/python -I spike/segmem/eval_segmem.py --app --ckpt /Users/sriv/Space/progress/All-Mixer/teacher-distill-results/duality_r1/best_sdr.pt --device mps --out spike/segmem/results/r1_app_3s.json
.venv/bin/python -I spike/segmem/eval_segmem.py --app --ckpt /Users/sriv/Space/progress/All-Mixer/teacher-distill-results/duality_r1/best_sdr.pt --device mps --fr 267 --block 108032 --out spike/segmem/results/r1_app_5s.json
```
Stats: per-song `A` (off) and `D` (on) in `per_song`; delta = D - A; t interval mean +- t(0.975, 48) * sd(ddof=1) / 7.

## Segment-memory fallback (live)

Commit 44657d8 (ladder, mid-play switch-off), real built extension (`bun run build` of that commit), Chrome for Testing 159, M1, real audio output (`MUTE=0`), 177.5 s MUSDB18-HQ clip, `RELOAD=0`, one launch per row, driver `live8.mjs` (new env `MODEL_DIR` for an alternate model server root, `STALL_MS` / `STALL_AFTER_MS` for `debug.mlStallMs` / `debug.mlStallAfterMs`). The memory file is `models-out/segmem-r1/duality_segmemkv_fp16.onnx` served as the installed `duality.onnx` (no `allMixer.segmem` flag). Each launch waited for a 1-minute load below 2 (the machine also ran other work, so it was not idle). n=1 per row: these show the paths work, not rates. Underruns are the `AudioContext.playbackStats` delta over the play window after READY. Logs: `spike/segmem/results/segmem_fallback_live/` (gitignored).

| Run | Delay | File / setup | Plays | Ladder | Switch-offs | ML misses | Slow steps | Worklet bypass | Underruns (events) |
|---|---|---|---|---|---|---|---|---|---|
| a3 | 5 s | memory file | yes | on (p95 1760, gate 1811) | 0 | 0 | 2 | no (engine ml) | 0 |
| a, a2 | 5 s | memory file | yes | off (memory-on warm-up over the gate: step 1760 to 1960 against 1793 to 1815) | 0 | 0 | 0 | no | a 2, a2 1 |
| b | 5 s | memory file, stall 600 ms after 20 s | yes | on (p95 1775, gate 1802) | 1 (`late-steps late=2`, 4 s after READY) | 0 | 35 | no (engine ml at the end) | 1 |
| c1, c2, c3 (before fix dc8314e) | 3 s | memory file | no | refused in `planRof` before the ladder (base 750, 756, 765 ms, limit 742) | 0 | n/a | n/a | n/a | n/a |
| n1 (after fix) | 3 s | memory file | yes | plan on-refused (base 769, off-base 678), warm-up slow (p95 1027.5, gate 1022.6), then off (1019.3, 1022.6) | 0 | 0 | 3 | no (engine ml) | 1 |
| n2 | 3 s | memory file | no | plan on-refused (base 749, off-base 674), warm-up slow x3 (p95 1035.5 / 1035.8 / 1041.4 against gate 1018.1 / 1031.5 / 1031.5), "too slow" | 0 | n/a | n/a | yes (engine bypass) | n/a |
| n3 | 3 s | memory file | yes | plan on-refused (757, 671), slow (1046.1, 1013.6), then off (1022.8, 1033.7) | 0 | 0 | 5 | no | 5 |
| n4 | 3 s | memory file | yes | plan on-refused (795, 707), off first try (1023.5, 1049.4) | 0 | 0 | 2 | no | 6 |
| n5 | 3 s | memory file | yes | plan on-refused (757, 673), off first try (1015.2, 1015.9) | 0 | 0 | 55 | no | 0 |
| na | 5 s | memory file | yes | on (p95 1776.8, gate 1792.8) | 1 (`late-steps late=2`, step 1875 ms, 9 s after the ladder line) | 0 | 1 | no | 0 |
| nd | 5 s | shipped `duality.onnx` | yes | no ladder line | 0 | 0 | 2 | no | 0 |
| c4 | 3 s | memory file, `allMixer.segmem='0'` | yes | memory forced off, baseMs 688 | 0 | 0 | 4 | no | 5 |
| d | 5 s | shipped `duality.onnx` | yes | no memory inputs, no ladder line, no ORT error | 0 | 0 | 6 | no | 3 |
| e | default MDX | shipped | yes | n/a | 0 | 0 | 0 | no | 0 |

Findings:
- Run b: the switch-off came from the memory-on steps themselves (1805 to 1829 ms against a 1802 ms gate), 2 slow steps in 10 s, before the stall began (the stall starts about 20 s after warm-up). The stall then made every step 2.2 s on memory off; no stop, no reload, engine stayed `ml`, sound kept playing. The stall did not trigger the switch-off, so a stall-caused switch-off is not shown.
- Memory on at 5 s sits at the gate on this M1: 1 of 3 launches passed it, and the passing ones had 2 and 3 slow steps.
- Run c, before the fix: `planRof` gated on the memory-on base step (750 to 765 ms against 742), so the plan was refused and memory off never ran. Commit dc8314e (`planWithLadder`, `src/ml/segmem-ladder.ts:43`) re-times the base with memory off before "too slow". After it, 4 of 5 launches at 3 s play (n1, n3, n4, n5) and none is refused at the plan gate. n2 ended "too slow" legitimately: memory-off warm-up p95 was 0.4 to 1.7 % over the gate on all 3 attempts (the same margin n1 and n3 failed once before passing).
- Underruns are the end minus start of the play window (n1 1, n3 5, n4 6, n5 0); n5 had 55 slow steps and no underrun, no switch-off.
- Run d: ORT ignores the extra memory output names on the shipped file in the real browser (played 100 s, no error line).
- Bit-identical memory-off output against the shipped file: not rerun here; the earlier CPU result is in "One file, two modes" (max diff 0).

## Memory gain on Duality deux and sw (app chained, mps)

### Setup
- Models: `deux` (vocals only) and `sw` (vocals, drums, bass; hop 512). Songs: `spike/finetune/eval_set.json`, 30 s windows, 49 MUSDB18-HQ test songs. Device mps, fp32, memory off vs on, one run per setting. Run time 44 to 52 min each (deux 3 s 52, sw 3 s 45, deux 5 s 52, sw 5 s 44 min), load average 3.6 at start and 3.1 at end on 8 cores.
- Inputs: `spike/segmem/results/{deux,sw}_app_{3s,5s}.json`. Recomputed table: `spike/segmem/results/deux_sw_app_summary.json` (script not kept in the repo).
- Instrumental = mix minus vocals estimate.
- Stats: for each stem, songs with a nonfinite off or on SDR are dropped; delta = on minus off per song; 95% CI is a t interval on the paired differences (same formula as `eval_segmem.py` `summ`, df n-1); wins = songs with delta > 0.
- Dropped songs: bass at 3 s and 5 s, "Speak Softly - Like Horses" and "Tom McKenzie - Directions" (silent bass reference in the window, SDR -inf). No other stem lost a song. Bass rows have n = 47.

### Quality (SDR dB)
| model | stem | geometry | n | off | on | delta | 95% CI | wins |
|---|---|---|---|---|---|---|---|---|
| deux | vocals | 3 s | 49 | 12.261 | 13.057 | +0.797 | [+0.336, +1.258] | 45/49 |
| deux | vocals | 5 s | 49 | 12.920 | 13.442 | +0.522 | [+0.345, +0.698] | 46/49 |
| sw | vocals | 3 s | 49 | 12.386 | 13.171 | +0.785 | [+0.601, +0.970] | 48/49 |
| sw | drums | 3 s | 49 | 11.199 | 12.278 | +1.079 | [+0.848, +1.310] | 48/49 |
| sw | bass | 3 s | 47 | 8.298 | 9.827 | +1.528 | [+1.027, +2.030] | 44/47 |
| sw | instrumental | 3 s | 49 | 18.418 | 19.203 | +0.785 | [+0.601, +0.970] | 48/49 |
| sw | vocals | 5 s | 49 | 12.869 | 13.558 | +0.689 | [+0.526, +0.852] | 49/49 |
| sw | drums | 5 s | 49 | 12.152 | 12.865 | +0.713 | [+0.522, +0.905] | 44/49 |
| sw | bass | 5 s | 47 | 9.535 | 10.447 | +0.912 | [+0.589, +1.236] | 45/47 |
| sw | instrumental | 5 s | 49 | 18.902 | 19.591 | +0.689 | [+0.526, +0.852] | 49/49 |

Sw instrumental delta equals the vocal delta because instrumental is mix minus the vocal estimate: the error vector is the same, so the paired SDR difference is the same (only the reference power differs). It is not independent evidence.

### Parity
Empty-cache max abs diff vs the stock forward is 0.0 for deux and sw on cpu and mps (`parity_{deux,sw}_{cpu,mps}.json`: `d_none_vs_stock` and `d_empty_tensor_vs_stock`). A non-empty cache changes the output (deux cpu 0.062), as intended. Importing `segmem` patches the vendored mbr RMSNorm eps and Attend via `duality_torch`, so the deux parity holds under that patch.

### Geometry
| model | geometry | frames | chunk (samples) | block (samples) | cache frames |
|---|---|---|---|---|---|
| deux | 3 s | 166 | 72765 | 63488 | 144 |
| deux | 5 s | 267 | 117306 | 108032 | 245 |
| sw (hop 512) | 3 s | 143 | 72704 | 63488 (124x512) | 124 |
| sw (hop 512) | 5 s | 230 | 117248 | 108032 (211x512) | 211 |

### Cost per chunk (`cost_deux_sw.json`, mps, noisy: load average about 1.4 to 3.2 across runs, 1 song, 5 reps, 3 warm-up chunks dropped)
| model | geometry | GFLOP off | GFLOP on | step ms off | step ms on | cache MB |
|---|---|---|---|---|---|---|
| deux | 3 s | 621 | 711 (+14.4%) | 1391 | 1622 (+16.6%) | 106 |
| deux | 5 s | 1039 | 1228 (+18.2%) | 2190 | 2697 (+23.2%) | 181 |
| sw | 3 s | 534 | 610 (+14.1%) | 1200 | 1394 (+16.2%) | 94 |
| sw | 5 s | 890 | 1046 (+17.6%) | 1947 | 2278 (+17.0%) | 161 |

Step times are M1 mps torch, not the browser WebGPU path; the ms ratio moves by a few points between reps.

### Reproduce
From the worktree root, `eval_segmem.py --app --model deux|sw --device mps` (checkpoint flags as for the model; the logs did not record them):
```
.venv/bin/python -I spike/segmem/eval_segmem.py --app --model deux --device mps --out spike/segmem/results/deux_app_3s.json
.venv/bin/python -I spike/segmem/eval_segmem.py --app --model deux --device mps --fr 267 --block 108032 --out spike/segmem/results/deux_app_5s.json
.venv/bin/python -I spike/segmem/eval_segmem.py --app --model sw --device mps --out spike/segmem/results/sw_app_3s.json
.venv/bin/python -I spike/segmem/eval_segmem.py --app --model sw --device mps --fr 230 --block 108032 --out spike/segmem/results/sw_app_5s.json
```

### Verdict
- deux: memory helps vocals at both delays, CI excludes 0 (3 s +0.80 dB, 5 s +0.52 dB, 45/49 and 46/49 wins). Cost is +14% GFLOP and +17% step time at 3 s, +18% GFLOP and +23% at 5 s.
- sw: all four stems improve at both delays, every CI excludes 0 (+0.69 to +1.53 dB; bass gains most, +1.53 at 3 s). Cost is +14% GFLOP and +16% step time at 3 s, +18% and +17% at 5 s.
- One run per setting on 49 songs of one 30 s window each. Gains are 0.5 to 1.5 dB for a 14 to 23% cost; whether that pays off live depends on step-time headroom, not measured here.

## K/V-cache ONNX export parity (deux, sw, Duality)
CPU ORT, MUSDB test song 0 ("AM Contra - Heart Peripheral"), 3 s geometry, 8 chained chunks. `parity_segmem_onnx.py` (deux, sw), `duality_unchanged.py` (Duality). Exports from `export_segmem.py --model deux|sw` in `models-out/segmem-{deux,sw}/`. Json: `results/segmem_export_parity_{deux,sw}.json`.

| model | fp32 file vs torch memory mode (max mask diff) | empty cache, fp16 file vs shipped `models-out/<model>.onnx` | keep `[n, end]` vs slice of keep `[end]` |
|---|---|---|---|
| deux (166 frames, keep 144) | 2.1e-4 | 0.0 (bit-identical, 8/8 chunks) | 0.0 |
| sw (143 frames, keep 124) | 6.4e-5 | 0.0 (bit-identical, 8/8 chunks) | 0.0 |

- sw first export was not identical (0.06 to 0.18). Cause: shipped `sw.onnx` builds the RoPE angles inside the graph (arange, einsum with freqs, cos, sin) and the fp16 converter makes the angles fp16; `export_segmem.py` used a constant fp32 cos/sin table rounded to fp16 afterwards. Fix: for `sw` the export builds the same in-graph angles (once for all layers). fp32 file stays exact (6.4e-5 vs torch). Empty-cache fp32 file vs shipped fp16 file is 0.127: that is the shipped file's own fp16 angle error, not a bug of the cache path.
- Duality unchanged: new fp16 export of `duality_r1/best_sdr.pt` vs `models-out/segmem-r1/duality_segmemkv_fp16.onnx`, non-empty random fp16 cache (144 frames), T = 166: keep `[144]` vs `[144]`, `[100]` vs `[100]`, `[100]` vs `[100, 100]`, `[144]` vs `[144, 144]`: masks and all 12 cache outputs max diff 0.0.
- keep `[n, end]` with end > n returns the n frames ending at `end` (cache shape `[bands, n, 512]`); checked as a slice of the keep `[end]` output on a non-empty cache (column above).

### WebGPU fp16 smoke of the memory files (deux, sw)
`web_smoke_kv.mjs <dump-dir> [mf]` (generic, reads `meta.json` from `parity_segmem_onnx.py --dump`). Reference `mf_i.f32` = CPU ORT fp16 chained with the same features and keep (6 chunks, song 0, 3 s geometry). Chrome for Testing 159.0.8154.6, adapter Apple M1 (metal-3, shader-f16 yes), ORT-web WebGPU, cache fed back as `gpu-buffer`, step 0 starts from an empty cache, steps 1 to 5 run with 144 (deux) or 124 (sw) cached frames.

| model | chunks | non-finite in masks | non-finite in all 24 cache outputs (every step, read back) | max mask diff vs CPU fp16 | mean diff |
|---|---|---|---|---|---|
| deux | 6 | 0 | 0 | 1.10 (per step 0.25 to 1.10; mask peak about 5 to 8) | 2.4e-3 |
| sw | 6 | 0 | 0 | 0.85 (per step 0.29 to 0.85; mask peak about 4 to 5.5) | 1.2e-3 |

- The max diff is a few outlier bins from fp16 attention and RoPE rounding on GPU vs CPU kernels; the mean is about 1e-3. Not compared against fp32 or SDR here.
- Step time on this run (machine not quiet, headed): deux 1.57 to 1.75 s, sw 1.50 to 1.64 s per chunk, not a benchmark.

## deux-mem and sw-mem live (s4)

Real Chrome for Testing 159.0.8154.6 (headed, WebGPU, M1, `--mute-audio`), built extension from feat/segmem-deux-sw, `spike/segmem/live8.mjs` with `MODEL_DIR=models-out/hf` (local manifest, v3 files), `MODEL=deux|sw INSTALL_ID=<id>-mem` (new env: the installed key differs from the menu id), 3 s delay, RELOAD=0, local clip. 5 launches per model, interleaved, driver-scripted. Machine not quiet: 1-min load 1.4 to 3.8 at launch (other sessions running), so absolute ms are noisy (benchmark-checklist: not a clean bench).

Ladder (one log line, the same on all 10 launches): `ladder on-refused stage=plan base=<on>ms off-base=<off>ms delay=3000ms planned-off=0`, then the popup shows "too slow for a 3 s delay (a step takes <off> ms ...)", engine bypass, no error or NaN line in the page or worker log. So memory on refused, same file memory off refused, too slow.

Step ms, memory on vs off (warm-up gate value baseMs = max of the 6 measured steps, from the ladder line; ms):

| model | on median / min | off median / min | on/off |
|---|---|---|---|
| deux-mem | 1061 / 1059 | 925 / 921 | +14.7% |
| sw-mem | 1172 / 1168 | 1018 / 1017 | +15.1% |

deux-mem per-step median over the 5 launches (prof records, 6 measured steps each): on 1046 (min 1031.4), off 918.7 (min 911.5). sw prof records were not captured by the driver in any launch (0 records, ladder lines only). Old files for comparison (old manifest, legacy ids seeded): deux 1018 to 1023 ms, sw 1128 ms: the memory file with memory off is faster than the legacy file (deux 925, sw 1018).

Old ids: legacy `deux` and `sw` installed records (v2 and v1 files, seeded into OPFS) still load and run as before (`SEED=` hook in live8.mjs, `seed.mjs`): engine starts, same too-slow refusal at 3 s with no ladder line (legacy file has no cache input), no error.

Upgrade flow (legacy deux v2 installed, server switched to the new manifest, `model-install` for `deux`): `deux-mem@v3` downloads while `v2-deux.onnx` stays; storage flips to `modelInstalled.deux-mem@v3` and the v2 files are removed only after it (0.8 s then 0.9 s polling at 150 ms): old file pruned only after the new one installed.

keep metadata, real ORT-web 1.30.0 WebGPU session (`inputMetadata` is an array): deux-mem and sw-mem `keep` shape `["keepn"]` (symbolic) so `segmemLayout` gives keep2 (`k[0] !== 1`); duality-mem `keep` shape `[1]` so keep stays `[n]`; v2 duality.onnx and deux.onnx have only input `x`.

Forced dev run (skip the planner gate so memory-on plays): added in s5, see the next section.

## Memory-on live playback (s5)

Dev override `localStorage['allMixer.segmemForce'] = '1'` (ml.html page; driver env `SEGMEMFORCE=1`): on a memory file, `planRof` drops its "step fits the block" limit (`skipSpeedGate`, the delay limit stays) and the memory-on warm-up gate passes. Off by default. The runtime late-step switch-off stays active. Real Chrome for Testing 159, M1, headed, real audio output (`MUTE=0`), local files via `MODEL_DIR=models-out/hf` (v3 files), local clip, RELOAD=0, 100 s play window, one launch per row, machine not quiet. Logs in the scratchpad: deux9.log, deux5b.log, sw5.log.

| model | delay | plan | ladder | misses | slow (leak lines) | underruns in play window | NaN / non-finite |
|---|---|---|---|---|---|---|---|
| deux-mem | 9 s (the model maximum) | 404 frames, gate 3825 ms | mode=on (warm-up p95 5577), `switch-off reason=late-steps` 13 s later (step 4936) | 0 | 2 | 0 | 0 |
| deux-mem | 5 s | 224 frames, gate 2128 ms | mode=on (p95 2253), switch-off 8 s later (step 2210) | 0 | 1 | 0 | 0 |
| sw-mem | 5 s | 199 frames, gate 2088 ms | mode=on (p95 2119), switch-off 8 s later (step 2106) | 0 | 1 | 0 | 0 |

- Memory on plays real output (vocal level lines non-zero, `nonfinite=0` on every `[leak]` line, no crash), then the ladder switches memory off when two steps run late; the stream then continues without a miss or underrun. Memory-on steps ran 2 to 30 % above the plan's gate (larger chunks worse: the cache adds attention cost the linear step model does not predict).
- Sustained memory-on is not reachable on this M1 for deux or sw: base step is about 0.94 of the audio time it covers, so memory-on steps cannot keep up with real time at any delay. This is why the planner refuses them (s4); the ladder is what keeps playback safe.
- A 10 s delay was tried first: with the speed gate dropped the plan took 900 frames and `SegmemState` threw (`cache 878 + frames 900 > 1100`), "Separation unavailable". Not a normal-use path (the planner refuses first), but planRof has no frame cap for memory files if the gate is ever relaxed. Delay 7 s with base 1 ms (earlier approach) failed the same way.

## fp16 diff: shipped vs memory (s7)

WebGPU fp16 vs CPU ORT fp16, max / p99.9 / mean of the abs mask diff over all values of 6 chained chunks (song 0, 3 s geometry, same features `x_i` for all four rows, Chrome for Testing 159.0.8154.6, Apple M1). Memory rows: `models-out/segmem-{deux,sw}/*_segmemkv_fp16.onnx`, empty cache at step 0, keep 144 / 124. Shipped rows: `models-out/hf/v2/deux.onnx`, `models-out/hf/v1/sw.onnx`, input `x` only. CPU reference from the saved `cpu16_ref.py`; its memory rows give 1.10 / 0.85, the same as the earlier smoke.

| model | max | p99.9 | mean |
|---|---|---|---|
| deux shipped | 1.48 | 0.064 | 1.9e-3 |
| deux memory | 1.10 | 0.077 | 2.4e-3 |
| sw shipped | 0.61 | 0.056 | 1.0e-3 |
| sw memory | 0.85 | 0.066 | 1.2e-3 |

Verdict: pre-existing. The shipped files show the same size of max diff (deux shipped is higher than deux memory); p99.9 and mean differ by under 1.3x, so it is a few outlier bins of fp16 GPU vs CPU kernels, not new with memory. Not compared against fp32 or SDR.

Run (repo root, scratch dir `$S`): `parity_segmem_onnx.py --model deux|sw --chunks 6 --dump $S/dump-<model>` (features), then `spike/segmem/fp16_diff.sh $S` (runs `cpu16_ref.py` and `web_smoke_kv.mjs` for all four; `web_smoke_kv.mjs` got `meta.mem === false` for plain models and the p99.9 line).

## Browser SDR, WebGPU fp16, memory on vs off (s6)

Real Chrome for Testing, WebGPU fp16, the built extension's offline path, driven by `web_sdr.py run|summary` (`web_sdr.mjs`, `web_sdr_page.ts`). Memory off = `allMixer.segmemEmpty=1`. SDR in dB against the musdb18hq stems.

This is a fixed 15-song subset (first 15 of `eval_set.json`, 30 s clips from 30 s, listed in `sdr15.json`), because of browser time. Not the full 49.

Geometry: deux block 63488 samples / 166 frames; sw block 63488 / 144 frames (torch uses 143). Offline path delayMs 1646. The live frame plan depends on GPU speed, so frames can differ from the torch run.

| stem | off | on | delta | paired 95% CI (bootstrap) | wins | torch delta, same 15 | torch delta, 49 |
|---|---|---|---|---|---|---|---|
| deux vocals | 13.27 | 13.76 | +0.49 | 0.31 to 0.70 | 13/15 | +0.47 | +0.80 |
| sw vocals | 13.54 | 14.30 | +0.76 | 0.60 to 0.96 | 15/15 | +0.76 | +0.79 |
| sw drums | 11.48 | 12.49 | +1.01 | 0.71 to 1.35 | 15/15 | +1.03 | +1.08 |
| sw bass | 9.05 | 10.12 | +1.07 | 0.56 to 1.69 | 13/15 | +1.11 | +1.53 |

Web and torch agree per song within about 0.1 dB, except a few off-runs (e.g. sw Carlos Gonzalez vocals off 12.42 web vs 12.99 torch). The deux losses are Cristina Vane and Detsky Sad (also losses in torch). No NaN or non-finite samples in any pass; geometry check passed on all four.

Time per pass (14 songs, song 0 scored earlier): deux off 7.1 min, deux on 8.0, sw off 7.4, sw on 8.0. Median wall per song: deux 29.3 s off, 33.0 s on; sw 27.0 s off, 29.7 s on.

Run (repo root, scratch dir `$SD`): `.venv/bin/python -I spike/segmem/web_sdr.py run --model deux|sw --mem off|on --out $SD`, then `web_sdr.py summary --model deux|sw --out $SD --torch spike/segmem/results/<m>_app_3s.json`.

## sw long vs short chunk gap (memory off)

Device mps (this Mac, 8 GB), base commit 94baecd, 49 MUSDB test songs. Skelpolu - Resurrection skipped (silent vocal reference, `eval_sw_long.py:51`). Bass n=47 (Speak Softly - Like Horses has bass -inf in long mode).
Geometry: 3 s 143 frames / 63488 samples, 5 s 230 frames / 108032, long chunk 588800, step 294400, Hamming OLA. Long mode uses `chunk_attend` (batch sliced by 8 for mps memory): same math, not bit-identical.

| stem | mean dB: long / 3 s / 5 s | long minus 3 s | long minus 5 s |
|---|---|---|---|
| instrumental | 20.137 / 18.418 / 18.902 | +1.719 [+1.447, +1.990], W/L 48/1 | +1.235 [+1.035, +1.452], 49/0 |
| vocals | 14.104 / 12.386 / 12.869 | +1.719 [+1.447, +1.990], 48/1 | +1.235 [+1.035, +1.452], 49/0 |
| drums | 14.111 / 11.199 / 12.152 | +2.912 [+2.512, +3.334], 48/1 | +1.959 [+1.671, +2.262], 48/1 |
| bass (n=47) | 11.637 / 8.298 / 9.535 | +3.339 [+2.782, +3.935], 45/2 | +2.103 [+1.754, +2.484], 47/0 |

Delta: mean dB, paired bootstrap 95% CI in brackets (10k, seed 0), W/L = songs won/lost.
GO rule (long-3s instrumental >= +0.5 dB and CI lower > 0) passes: GO. Deux long-short gap for comparison: +2.626.
Wall, one run each: 3 s ~1232 s, 5 s 1224 s, long 4714 s. The 3 s run shared the GPU with other smoke tests, so times are indicative only.

## sw short-chunk fine-tune: gate FAIL, not shipped

Candidate: snap_4283 of a 5400-step run (lr 1e-5, crops of 97 to 280 frames, targets from sw's own long mode), picked on the 14 held-out MUSDB validation songs. Baseline: shipped sw-mem v3. 49 MUSDB test songs, instrumental SDR (mix minus vocals), paired bootstrap 95% CI, both sides on an RTX 3060 Ti.

| cell | delta dB | 95% CI | songs improved | result |
|---|---|---|---|---|
| memory on, 3 s | +0.213 | [+0.134, +0.310] | 43/49 | pass |
| memory on, 5 s | -0.094 | [-0.411, +0.107] | 24/49 | FAIL |
| memory off, 3 s | +0.661 | [+0.442, +0.866] | 47/49 | pass |
| memory off, 5 s | +0.443 | [+0.307, +0.603] | 47/49 | pass |

- The rule, fixed before training, needs a CI above 0 for memory on at both 3 s and 5 s. The shipped sw stays.
- With memory on at 5 s, one song (PR - Happy Daze) lost 6.69 dB; the cause is unknown. The mean of the other 48 songs is +0.043 dB.
- Validation scores stopped improving after about step 1600.
- A first run was stopped at step 889, 1.03 dB below shipped. The sw config sets dropout to 0.1 and training used it. The PC training set also had empty drums and other stems. Both are fixed in `spike/duality_ft/ft_common.py` and `spike/finetune/teacher_data.py`.

Files: `results/sw_ft_gate_base.json`, `results/sw_ft_gate_cand.json`, `results/sw_ft_pick.json`, `results/sw_ft_check_verdict.json`.

## Guitar split chunk gap: rules, fixed before the full run

Question: how much does becruily's Mel-Band RoFormer guitar model lose at the app's chunk compared with a long chunk? It only decides whether a short-chunk fine-tune is worth planning. Results are in "Guitar split chunk gap: full run" below.

Setup: MUSDB18-HQ test, `spike/finetune/eval_set.json` windows (30 s from 30 s; silent-vocal song left out, 49 songs), this Mac (mps). Input is mixture minus true vocals. All conditions use the app's streaming scheme (`src/ml/roformer.ts`) with the same 22016 overlap; only the block changes. The model also gets the history the app gives it (chunk minus block): the app's chunk is 6.0 s, a 5.5 s block plus 0.5 s history.

| condition | block | model chunk (samples, s) |
|---|---|---|
| short | 132352 | 155232, 3.52 |
| app | 242432 | 265041, 6.01 |
| long | 462592 | 485100, 11.00 (the yaml's `audio.chunk_size`) |

The stream starts 242550 samples (5.5 s) before the window and reads real song audio until the block that completes the window.

Measures, per song and condition:

- P1, true stems: drums+bass energy share of the guitar output (`shares()` in `spike/bench/guitar_bench.py`), in dB with a floor of -40 dB. Lower is better. Vocals, other and resid shares and the output level are stored too.
- P2, independent model: SDR of the output against the guitar stem of sw (BS-RoFormer SW, long mode, full mixture).
- S: SDR of app and short against becruily's own long output. This is agreement, and it favours long by construction.

A song is skipped when the sw guitar stem in the window is more than 30 dB below the accompaniment (RMS). The rule uses sw only.

Statistics (`stats_guitar_gap.py`): per-song gap long minus app (main) and long minus short, signed so positive means long is better; mean, 95% and 97.5% CI by paired bootstrap (10k, seed 0), songs better and worse, n.

GO rule, on long minus app, with the 97.5% CI because there are two main measures:

- GO: the lower bound is above 0 on P1 or P2, and the other one is not significantly against long.
- NO-GO: not GO, and the upper bound is below 0.5 dB on P1 and below 0.3 dB on P2.
- INCONCLUSIVE: anything else, including P1 and P2 significantly disagreeing.

S never decides.

What the measures cannot show:

- P1 says nothing about missing guitar, or about keys and other `other` content wrongly kept as guitar. A model that outputs less guitar can also leak less (read it with the level and other shares).
- P2 can reward mistakes both models share, and sw itself uses long context, which may favour long.
- S only shows that outputs differ, not which one is right.
- MUSDB has no guitar stem, and `other` is never guitar quality.

Chunker check (`guitar_gap_parity.py`): an identity model returns its input (max error 2.4e-07, all three conditions). Against the real `GuitarStage` (guitar.onnx fp16, WebGPU in Chrome) over 16.0 s, the torch fp32 app path gets 35.0 dB SDR where guitar plays (Angels In Amplifiers - I'm Alright, output -6.8 dB under the accompaniment; long block 15.7, short 11.0) and 20.0 dB on a window with almost none (AM Contra - Heart Peripheral, -37.9 dB; a song the skip rule drops).

Cause of the difference (`guitar_gap_identity.py`): WebGPU fp16 arithmetic, not chunking. The app's model input matches torch's STFT of the torch chunks at 136 dB, and its masks stitched in torch match `GuitarStage` at 122 dB or more. On that same input, against torch fp32 (quiet / guitar window): WebGPU fp16 19.5 / 35.0 dB, ONNX fp16 on CPU 38.9 / 49.0, torch fp16 on mps 46.9 / 60.5, torch fp32 with the export's RMSNorm rewrite 57.8 / 103.3.

Run (repo root; `$D` = absolute path of `musdb18hq/test`, only read; resumable):

```
.venv/bin/python -I spike/segmem/guitar_gap_parity.py --data $D --dir <scratch> --song <name>
.venv/bin/python -I spike/segmem/guitar_gap_identity.py --data $D --dir <scratch> --song <name>
.venv/bin/python -I spike/segmem/eval_guitar_gap.py --data $D --cache .cache/guitar-gap/sw --out spike/segmem/results/guitar_gap.json
.venv/bin/python -I spike/segmem/stats_guitar_gap.py spike/segmem/results/guitar_gap.json spike/segmem/results/guitar_gap_stats.json
```

## Guitar split chunk gap: full run

Verdict: **NO-GO**. The 11.0 s chunk shows no gain over the app's 6.0 s chunk on P1 or P2, so this run gives no reason to plan a short-chunk fine-tune of the guitar model.

The GO rule, as committed in 2687e9a before the run (section above, "GO rule"; code in `stats_guitar_gap.py`, `verdict()`), applies to long minus app with the 97.5% CI:

> - GO: the lower bound is above 0 on P1 or P2, and the other one is not significantly against long.
> - NO-GO: not GO, and the upper bound is below 0.5 dB on P1 and below 0.3 dB on P2.
> - INCONCLUSIVE: anything else, including P1 and P2 significantly disagreeing.

Neither lower bound is above 0 (P1 -0.28, P2 -0.16 dB). Both upper bounds are under their limits (P1 0.39 < 0.5, P2 0.22 < 0.3 dB).

Setup is the one above: torch fp32 on mps, one run per song and condition. 49 songs ran, 38 are used. 11 were skipped because the sw guitar stem is more than 30 dB below the accompaniment (all 11 are between -76 and -101 dB): AM Contra - Heart Peripheral, Little Chicago's Finest - My Own, M.E.R.C. Music - Knockout, PR - Happy Daze, PR - Oh No, Punkdisco - Oral Hygiene, Sambasevam Shanmugam - Kaathaadi, Side Effects Project - Sing With Me, Speak Softly - Broken Man, Speak Softly - Like Horses, The Easton Ellises (Baumi) - SDRNR. No output had a non-finite sample and no window needed zero padding.

Per condition, mean / median over the 38 songs, in dB:

| chunk | P1 drums+bass leak (lower is better) | P2 SDR vs sw (higher is better) | mean output level vs accompaniment |
|---|---|---|---|
| 3.5 s (short) | -23.83 / -23.57 | 6.64 / 7.17 | -8.62 |
| 6.0 s (app) | -24.08 / -23.89 | 6.99 / 7.41 | -8.70 |
| 11.0 s (long) | -24.09 / -23.89 | 7.00 / 7.20 | -8.69 |

Paired differences per song, in dB. Positive means the longer chunk, named first, is better. For P1 that is less leak (shorter minus longer), for P2 more SDR (longer minus shorter). The CI is a percentile bootstrap of the mean, resampling songs (10000 resamples, seed 0).

| difference | measure | mean | median | 95% CI | 97.5% CI | better / worse / tie | n |
|---|---|---|---|---|---|---|---|
| 11.0 minus 6.0 s (decides) | P1 | +0.02 | +0.01 | [-0.24, +0.33] | [-0.28, +0.39] | 20 / 16 / 2 | 38 |
| 11.0 minus 6.0 s (decides) | P2 | +0.01 | -0.04 | [-0.14, +0.19] | [-0.16, +0.22] | 17 / 21 / 0 | 38 |
| 11.0 minus 3.5 s | P1 | +0.26 | 0.00 | [-0.05, +0.61] | [-0.09, +0.68] | 18 / 18 / 2 | 38 |
| 11.0 minus 3.5 s | P2 | +0.36 | +0.20 | [+0.10, +0.66] | [+0.07, +0.71] | 27 / 11 / 0 | 38 |
| 6.0 minus 3.5 s | P1 | +0.25 | +0.03 | [-0.04, +0.60] | [-0.08, +0.66] | 20 / 16 / 2 | 38 |
| 6.0 minus 3.5 s | P2 | +0.35 | +0.21 | [+0.18, +0.53] | [+0.16, +0.55] | 33 / 5 / 0 | 38 |

The 11.0 minus 6.0 s and 11.0 minus 3.5 s means, CIs and counts are in `results/guitar_gap_stats.json`. The medians and the 6.0 minus 3.5 s rows were computed afterwards from `results/guitar_gap.json` with the same bootstrap; they are not part of the rule. The two P1 ties are songs at the -40 dB floor.

Outliers:

- 11.0 minus 6.0 s: the mean stays near zero without the largest song. P1 goes from +0.02 to -0.10 dB without Carlos Gonzalez - A Place For Us (+4.29), P2 from +0.01 to -0.06 dB without Triviul feat. The Fiend - Widow (+2.51).
- Against 3.5 s: a few songs raise the means above the medians. P1's mean falls to about 0.01 dB without the three largest absolute differences of each row (Mu - Too Bright and Buitraker - Revo X in both, plus Carlos Gonzalez for 11.0 minus 3.5 s and The Doppler Shift - Atrophy for 6.0 minus 3.5 s). P2 stays positive without them (+0.17 dB for 11.0 minus 3.5 s, +0.23 dB for 6.0 minus 3.5 s). The largest P2 song, Widow, has an sw guitar stem at -27.8 dB, close to the skip limit.

S, which never decides: SDR against becruily's own long output is 16.26 dB for app and 14.05 dB for short.

Limits:

- MUSDB has no real guitar stem, so neither measure is guitar quality.
- P1 cannot show missing guitar, or keys and other content kept as guitar.
- P2 can reward mistakes that becruily and sw share, and sw itself uses long context.
- The run is torch fp32, not the app's WebGPU fp16 (see the chunker check above: 20.0 to 35.0 dB SDR between the two on two 16 s windows).
