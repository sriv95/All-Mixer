---
name: verify-extension
description: Builds the All Mixer Chrome extension into dist/ and drives it in real Chrome with Playwright, using a throwaway profile and a local test server. Use to prove popup, background or storage behavior in a real browser, such as per-site Separate settings, before merging.
---

# Verify the extension in real Chrome

The popup, the background service worker and `chrome.storage` only behave for real inside Chrome with the unpacked `dist/`. Unit tests use fake storage.

## Launch

1. Build: `bun run build` (about 1 minute, writes `dist/`). It needs `public/ml/vocals.onnx` and `mdx.onnx`.
2. Playwright is not a repo dependency. Install it outside the repo: `npm i --prefix <scratch>/pw playwright-core`, then pass `PW_MODULES=<scratch>/pw`. The browser is the Playwright "chromium" build in `~/Library/Caches/ms-playwright` (run `npx playwright-core install chromium` if missing).
3. Run: `PW_MODULES=<scratch>/pw node skills/verify-extension/per-site.mjs dist <evidence-dir>`.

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

## Gotchas

- The popup is opened as a normal tab at `chrome-extension://<id>/popup/popup.html`, so its active-tab query would return itself. The script overrides `chrome.tabs.query` in that page to return the page under test. The popup code path is otherwise unchanged.
- The script finds a tab by exact URL. Two tabs with the same URL pick the first one and give false results, so use a distinct path for each tab.
- A site's settings are written on the first `set-tab-settings` while Separate is already on. Turning Separate on and not touching anything leaves `site:<host>` unsaved.
- Headless is the new headless mode (`channel: 'chromium'`), which supports extensions. No audio or WebGPU is checked here.

## Evidence

Screenshots `step1.png` to `step5.png` go to the evidence directory, plus the console output. The script removes the temp profile and stops its server on exit, so nothing else needs cleanup.
