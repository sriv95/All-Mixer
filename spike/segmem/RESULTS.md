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
