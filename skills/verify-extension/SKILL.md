---
name: verify-extension
description: Builds the All Mixer Chrome extension into dist/ and drives it in real Chrome with Playwright, using a throwaway profile and a local test server. Use to prove popup, background or storage behavior in a real browser, such as per-site Separate settings, before merging.
---

# Verify the extension in real Chrome

The popup, the background service worker and `chrome.storage` only behave for real inside Chrome with the unpacked `dist/`. Unit tests use fake storage.

## Launch

1. Build: `bun run build` (about 1 minute, writes `dist/`). It needs `public/ml/vocals.onnx` and `mdx.onnx`.
2. Playwright is a devDependency (`playwright-core`). Run `bun install`, then install the browser once: `bunx playwright-core install chromium`. It goes to `~/Library/Caches/ms-playwright`. Set `PW_MODULES=<dir with node_modules>` only to load Playwright from somewhere else.
3. Run: `node skills/verify-extension/per-site.mjs dist <evidence-dir>`.

The script starts its own server on a free port bound to 127.0.0.1, and a fresh temp Chrome profile. The two hostnames are `localhost` and `127.0.0.1`. Both match the content script (`http://*/*`).

## Doctor

Run the script once. The first line, `PASS 1`, shows the service worker loaded and the popup rendered. If it throws before that, the build is stale or the extension failed to load: check `dist/manifest.json` exists.

## Drive

`per-site.mjs` runs the per-site Separate journey and prints `PASS` or `FAIL` per step with the value it read:

1. Site A, Separate on, vocal set to 35. Reads `#vocal-value`, `tab:<id>` in storage.session, `site:localhost` in storage.local.
2. Reload: still Separate, 35%.
3. Site A in a new tab: Default.
4. Separate on there: 35% returns.
5. Same tab to the other hostname: Default, and Separate shows 100% (defaults), not 35%.

Handles: `#tab-default`, `#tab-separate`, `#vocal` (range), `#vocal-value`. Storage is read through the service worker (`chrome.storage.local` and `.session`).

## Popup layout check

Use `popup-state.mjs` after a change to a model download row or the banner button, in place of a new browser script. It opens the real popup from `dist/` in a chosen state and prints one `RESULT` line and saves one screenshot per combination: `PASS`, `FAIL` (wrong or missing label, label on two lines, icon not 16x16, horizontal overflow, cut text, missing element) or `SKIP` with the reason the app cannot show it. Exit 1 on any `FAIL`.

`node skills/verify-extension/popup-state.mjs --state all --model all --where all --out $OUT` (about 4 min; add `--compact` for the compact view, `--help` for the options)

The active tab, its status and settings, the GPU adapter and the model messages are stubbed, so nothing is downloaded and it runs headless. So it does not prove that the engine reports those causes: the cause strings are copied from `src/ml/ml-worker.ts`. It shows the popup as a tab, not the real toolbar popup.

## Audio and picture timing checks

These two checks run the real extension against a time-coded clip and a tap on the audio output. They need ffmpeg and a built `dist/`. Run from the repo root and keep the generated files outside the repo (the examples use `$OUT`).

1. Generate the clip: `node skills/verify-extension/gen-marker.mjs $OUT/marker.mp4 600`. The picture holds a frame counter. The audio has a two-tone burst every 0.5 s that encodes the media time. The scripts do not ship a video.
2. Build the tapped dist: `bun run build`, then `node skills/verify-extension/build-tap.mjs dist $OUT/dist-tap`. It copies `dist/` and prepends `tap.js` to `content.js`. The tap logs the output level and tone ids every 20 ms as `[All Mixer tap]` console lines.
3. Delay-change check: `PW_MODULES=<worktree> HEADED=1 node skills/verify-extension/delay-change.mjs $OUT/dist-tap $OUT/marker.mp4 $OUT/run.jsonl 4,2,4,3`. It turns Separate on, waits `WARM` seconds (default 60), then sets each delay in the Advanced field and presses Apply, watching `HOLD` seconds (default 70) after each. Pass `none` to skip the changes.
4. Fresh-load check: `PW_MODULES=<worktree> HEADED=1 node skills/verify-extension/fresh-load.mjs $OUT/dist-tap $OUT/marker.mp4 $OUT/fresh.jsonl 3`. Each load is a new page with Separate already on. The last argument is the number of loads.
5. Read the delay-change run with `node skills/verify-extension/analyze.mjs $OUT/run.jsonl`. It prints one row per change. The columns are seconds of picture with no sound, picture with the wrong sound, picture skipped, picture replayed, audio skipped, audio replayed, hold span and heard-silent time, counted from the click to 65 s later. `TL=1` adds a timeline and `DBG=1` prints the heard minus picture offset. The fresh-load script prints a `summary` line per load in its jsonl.

Targets:

- 0 s of silent picture.
- 0 s of picture or audio skipped.
- The picture does not move before the audio starts (`pictureMotionBeforeAudioMs` is 0 in the fresh-load summary).
- Heard minus picture stays within 0.1 s.

Run these headed: `HEADED=1` is needed for audio and WebGPU. Each run takes several minutes.

Delays do not map one to one. The requested delay snaps to an ML segment bucket (`planMdx` in `src/ml/mdx-plan.ts:51-57` picks the longest segment whose latency fits). Apply is disabled when the value equals the current delay, so a change to the same value does nothing. Alternate values, as in `4,2,4,3`.

## Spinner recipe (real youtube.com)

`node skills/verify-extension/spinner-probe.mjs dist $OUT [video-id]` (headed, Separate on, needs network and a built `dist/`, about 2 min). For the first warm-up, a delay change and a fresh reload it samples every 80 ms: spinner shown, label text, and whether the overlay picture moved. It saves one player screenshot per label ("Preparing vocal separation", "Syncing the sound") and ends with `PASS` or `FAIL <why>`: the spinner must be on through each picture freeze and off while the picture moves. "Playing the last seconds" is allowed over a moving picture. After the reload it also logs the ad state and fails if that label shows while an ad is showing or within `AD_END_MS` (1000) of an ad end. Ads after the reload play out by default (a natural ad end is tested, ad length is random so repeat runs); `SKIP_ADS_AFTER_RELOAD=1` clicks Skip as on the first load.

`fresh-load.mjs` and `delay-change.mjs` mock `#movie_player` without `.ytp-spinner`, so they cannot catch spinner bugs. `.ytp-spinner` has a zero-height box: read its inline `display` and the label, and judge the look from the screenshot.

## Session memory recipe (real Chrome, real GPU)

Use it to check the Session memory modes (auto, on, off) of the RoFormer memory models after a change to the ladder, the speed gate or the popup buttons. It needs a built `dist/`, ffmpeg and a headed Chrome for Testing.

`node skills/verify-extension/session-memory.mjs --model duality --mode on --delays 5,7`

Options: `--model duality|deux|sw`, `--mode auto|on|off`, `--delays 5,7|max|min|def`, `--play <s>` (sustained play after the state settles), `--switch <mode>` (clicked at half of `--play`), `--dist`, `--models`, `--out`. `--models` defaults to `models-out/hf` of the main checkout and is only read: the script builds its manifest from the files in `v3/`. The clip is generated with `gen-marker.mjs` into the out folder (a temp folder by default; it holds `session-memory.log`, the clip and one popup screenshot per delay).

The script installs the model from a local server, sets the mode and each delay in the popup, and reads the worker's `[segmem]` lines. The last lines are one `RESULT` per delay: `ladder` (the mode the ladder chose), `warmp95` and `gate` (warm-up p95 and the speed gate, ms), `p95` and `steps` (step times seen during the run, only with `--play`), `bypass` (bypass or ML-stopped events), `mem` (the mode stored at the end, so after a `--switch` it shows the switched mode), then `playing=yes` or `playing=no text="..."`. "Too slow" is a result, not a failure.

A good result: `playing=yes`, `ladder` equal to the mode asked for (`off` prints no ladder line), `warmp95` below `gate`, `bypass=0`, and with `--play` a `p95` below `gate` and, after a switch, `switch=<mode>:<ladder>:playing`. Exit 0 means every delay gave a result; 1 means a driver failure or a state that never settled; 2 means bad arguments. The browser, server and profile are removed on every exit, also on error and Ctrl-C.

Speed numbers need a quiet Mac. Wait for a low load and no other Chrome before the run (an optional helper such as a `wait-quiet` wrapper that polls `uptime` works), and note `uptime` next to the numbers.

## Gotchas

- ML (Separate) needs headed Chrome. Headless fails with "no fp16 support".
- Click the Advanced button before using its controls. Playwright cannot fill or click inside the collapsed inert body.
- Popup `#ml-delay` Apply fails while the popup tab is in the background. Send `set-tab-settings` with the `tab:<id>` settings read from `chrome.storage.session` instead (as `spinner-probe.mjs` does).

- The popup is opened as a normal tab at `chrome-extension://<id>/popup/popup.html`, so its active-tab query would return itself. The script overrides `chrome.tabs.query` in that page to return the page under test. The popup code path is otherwise unchanged.
- A popup opened as a tab covers the video tab in the same window, so the video is hidden. With real playback, open the popup in its own window (CDP `Target.createTarget` with `newWindow: true`).
- ML starts only under a `https://www.youtube.com` or `https://music.youtube.com` parent (`ALLOWED` in `src/ml/ml-page.ts`). A localhost page gets no ML: route that origin to a stand-in watch page.
- The script finds a tab by exact URL. Two tabs with the same URL pick the first one and give false results, so use a distinct path for each tab.
- A site's settings are written on the first `set-tab-settings` while Separate is already on. Turning Separate on and not touching anything leaves `site:<host>` unsaved.
- Timing runs must use Chrome for Testing (or a Chromium at least as new as the user's Chrome): bundled Playwright Chromium 153 is ~12% slower on the ORT-web step. `live7.mjs` defaults to CfT 159 (`EXE` overrides).
- Headless is the new headless mode (`channel: 'chromium'`), which supports extensions. No audio or WebGPU is checked here.

## Evidence

Screenshots `step1.png` to `step5.png` go to the evidence directory, plus the console output. The script removes the temp profile and stops its server on exit, so nothing else needs cleanup.
