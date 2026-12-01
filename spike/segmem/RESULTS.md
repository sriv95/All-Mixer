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
