# Ship duality-mem (memory model v3)

Prepared locally, nothing below has been run. Files are in `models-out/`:
`hf/v3/duality-mem.onnx` (459,888,966 B), `hf/v3/duality-mem-meta.json`, new `hf/manifest.json`,
backup of the live one `hf/manifest.v2-live.json`.

## Steps, in this order

1. Upload the model folder (no manifest names it yet, so nobody downloads it):
   `uvx --from huggingface_hub hf upload sriv95/all-mixer-models models-out/hf/v3 v3`
2. Release the new extension build (the one with `duality-mem` in `MODEL_IDS`).
3. Upload the manifest last:
   `uvx --from huggingface_hub hf upload sriv95/all-mixer-models models-out/hf/manifest.json manifest.json`

## Why this order is safe

- v2 `duality.onnx` stays untouched on HF and the manifest still names `duality` v2, so builds before this one see the same entries as today (`parseManifest` skips ids not in its `MODEL_IDS`, so `duality-mem` is ignored).
- Step 1 adds files nobody references yet. Step 2 ships a build that works with the old manifest (it keeps the legacy `duality` v2). Step 3 is the only change users can see, and only new builds act on it: they offer the update to `duality-mem` v3.
- Never upload the manifest before step 2: it is harmless to old builds, but new-build users would be told to update before the build exists to do it.

## Rollback

Upload the backup as the manifest:
`uvx --from huggingface_hub hf upload sriv95/all-mixer-models models-out/hf/manifest.v2-live.json manifest.json`
New builds then see no `duality-mem` and keep using `duality` v2. The `v3/` folder can stay.

## Notes

- `kara2` v1 is in `LEGACY` in `scripts/model-manifest.mjs` (files stay in `v1/`), so a rerun keeps it. Manifest command: `bun run model-manifest duality-mem=3 deux=2 sw=1 drums=1 guitar=1 compat=2`.
- Live `compat` is v2: the README example says `compat=1`, so the script was run with `compat=2`.
