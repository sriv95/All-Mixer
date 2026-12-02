/**
 * Main-world script (manifest `world: "MAIN"`, document_start, all frames).
 * While the content script's audio graph captures a <video> (CAPTURE_ATTR), the element's own volume / muted
 * would reach the speakers one separator delay after the page set them. So the element stays at volume 1,
 * unmuted, and the page talks to virtual `volume` / `muted` accessors; the content script applies the values
 * after the delay. See src/shared/element-volume.ts. When capture ends the native values are restored.
 */
import { CAPTURE_ATTR, CAPTURE_EVENT, MUTED_ATTR, VOLUME_ATTR, VOLUME_EVENT } from '../shared/element-volume';

const proto = HTMLMediaElement.prototype;
const nativeVolume = Object.getOwnPropertyDescriptor(proto, 'volume')!;
const nativeMuted = Object.getOwnPropertyDescriptor(proto, 'muted')!;

interface Virtual {
  volume: number;
  muted: boolean;
}
const hooked = new WeakMap<HTMLMediaElement, Virtual>();

function publish(el: HTMLMediaElement, v: Virtual): void {
  el.setAttribute(VOLUME_ATTR, String(v.volume));
  el.setAttribute(MUTED_ATTR, v.muted ? '1' : '0');
  el.dispatchEvent(new Event(VOLUME_EVENT, { bubbles: true }));
}

function install(el: HTMLMediaElement): void {
  if (hooked.has(el)) return;
  // Seed from what the page has set so far, then pin the element itself.
  const v: Virtual = { volume: nativeVolume.get!.call(el), muted: nativeMuted.get!.call(el) };
  hooked.set(el, v);
  Object.defineProperty(el, 'volume', {
    configurable: true,
    get: () => v.volume,
    set: (x: unknown) => {
      const n = Number(x);
      if (!Number.isFinite(n)) throw new TypeError("Failed to set the 'volume' property on 'HTMLMediaElement': The provided double value is non-finite.");
      if (n < 0 || n > 1) throw new DOMException("Failed to set the 'volume' property on 'HTMLMediaElement': The volume provided (" + n + ') is outside the range [0, 1].', 'IndexSizeError');
      if (n === v.volume) return;
      v.volume = n;
      publish(el, v);
      el.dispatchEvent(new Event('volumechange'));
    },
  });
  Object.defineProperty(el, 'muted', {
    configurable: true,
    get: () => v.muted,
    set: (x: unknown) => {
      const m = Boolean(x);
      if (m === v.muted) return;
      v.muted = m;
      publish(el, v);
      el.dispatchEvent(new Event('volumechange'));
    },
  });
  nativeVolume.set!.call(el, 1);
  nativeMuted.set!.call(el, false);
  publish(el, v);
}

function uninstall(el: HTMLMediaElement): void {
  const v = hooked.get(el);
  if (!v) return;
  hooked.delete(el);
  delete (el as { volume?: number }).volume;
  delete (el as { muted?: boolean }).muted;
  nativeVolume.set!.call(el, v.volume);
  nativeMuted.set!.call(el, v.muted);
}

window.addEventListener(
  CAPTURE_EVENT,
  (e) => {
    const el = e.target;
    if (!(el instanceof HTMLMediaElement)) return;
    if (el.getAttribute(CAPTURE_ATTR) === '1') install(el);
    else uninstall(el);
  },
  true,
);
