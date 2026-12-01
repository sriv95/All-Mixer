#!/usr/bin/env python3
"""Fetch the Song Describer 2-min crops listed in manifest.tsv into a MUSDB-like layout (run on the PC, no audio via the Mac).
  python fetch_songdesc.py OUT_DIR LIST_TSV [K N]   # K N: only rows with index % N == K (parallel shards; Zenodo gives ~150 KB/s per stream)
Per row (source songdescriber): HTTP Range read from the Zenodo audio.zip (make_manifest.RangeFile), decode (soundfile),
mono -> stereo, resample to 44.1 kHz (soxr), write OUT_DIR/<id>/mixture.wav (PCM_16, like MUSDB train).
LIST_TSV gets `id<TAB>path` rows of tracks that decode, for make_targets.py. Resumable; each track retried once."""
import sys, os, io, csv, zipfile, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, soundfile as sf, soxr
import make_manifest as mm

out, lst = sys.argv[1], sys.argv[2]
K, N = (int(sys.argv[3]), int(sys.argv[4])) if len(sys.argv) > 4 else (0, 1)
zf = zipfile.ZipFile(mm.RangeFile(mm.ZEN % "audio.zip"))
idx = {i.filename: i for i in zf.infolist() if not i.is_dir()}
rows = [r for r in csv.DictReader(open(mm.MANIFEST, encoding="utf-8"), delimiter="\t") if r["source"] == "songdescriber"]
rows = rows[K::N]
good, bad = [], []
for r in rows:
    dst = os.path.join(out, r["id"], "mixture.wav")
    for attempt in (1, 2):
        try:
            if not os.path.exists(dst):
                x, sr = sf.read(io.BytesIO(zf.read(idx[r["download_url"][4:]])), dtype="float32", always_2d=True)
                if x.shape[1] == 1: x = np.repeat(x, 2, axis=1)
                x = x[:, :2]
                if sr != 44100: x = soxr.resample(x, sr, 44100)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                sf.write(dst + ".tmp.wav", x, 44100, subtype="PCM_16"); os.replace(dst + ".tmp.wav", dst)
            inf = sf.info(dst); assert inf.samplerate == 44100 and inf.channels == 2 and 30 < inf.duration < 140, (inf.samplerate, inf.channels, inf.duration)
            good.append((r["id"], dst, inf.duration)); break
        except Exception as e:
            print("fail", r["id"], attempt, repr(e), flush=True); time.sleep(2)
    else:
        bad.append(r["id"])
with open(lst, "w", encoding="utf-8", newline="\n") as f:
    for i, p, _ in good: f.write(i + "\t" + p + "\n")
print("DONE rows", len(rows), "good", len(good), "bad", len(bad), bad, "min/max dur %.1f %.1f" % (min(d for *_, d in good), max(d for *_, d in good)))
