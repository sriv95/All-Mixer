/**
 * Protocol between the MAIN-world volume hook (src/page/volume-hook.ts) and the content script.
 * Only the DOM is shared between the worlds, so both sides talk through attributes on the <video> plus plain
 * bubbling events (no detail payload).
 *
 * While the extension's audio graph captures an element, its output no longer follows `volume` / `muted` in step
 * with the picture (the separator delays it), so the hook keeps the element at volume 1 and unmuted, shows the page
 * the values it set, and the content script applies them after the delay.
 */
/** Content → hook: "1" while the graph captures this element, removed otherwise. Followed by CAPTURE_EVENT. */
export const CAPTURE_ATTR = 'data-all-mixer-vcapture';
export const CAPTURE_EVENT = 'all-mixer-vcapture';
/** Hook → content: the page's virtual volume (0–1) and muted ("1" / "0"). Followed by VOLUME_EVENT. */
export const VOLUME_ATTR = 'data-all-mixer-volume';
export const MUTED_ATTR = 'data-all-mixer-muted';
export const VOLUME_EVENT = 'all-mixer-volume';

/** Linear gain the page asked for: the virtual volume, 0 while muted. Unknown values (no hook) leave the sound alone. */
export function readElementGain(el: Element): number {
  const v = parseFloat(el.getAttribute(VOLUME_ATTR) ?? '');
  const volume = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
  return el.getAttribute(MUTED_ATTR) === '1' ? 0 : volume;
}
