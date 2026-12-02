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

Plan fit at 3 s (`planRof` in src/ml/rof-plan.ts run with bun, baseMs = the p90 of the 112-frame step as in ml-worker.ts:313-317):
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
