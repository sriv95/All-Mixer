import { describe, expect, it } from 'vitest';
import { CAPTURE_ATTR, CAPTURE_EVENT, MUTED_ATTR, VOLUME_ATTR, VOLUME_EVENT } from '../shared/element-volume';
import './volume-hook';

const capture = (v: HTMLMediaElement, on: boolean) => {
  if (on) v.setAttribute(CAPTURE_ATTR, '1');
  else v.removeAttribute(CAPTURE_ATTR);
  v.dispatchEvent(new Event(CAPTURE_EVENT, { bubbles: true }));
};

describe('volume hook', () => {
  it('keeps the page-set values virtual while captured, tells the content script, and restores them after', () => {
    const v = document.createElement('video');
    document.body.append(v);
    v.volume = 0.7;
    const seen: string[] = [];
    v.addEventListener(VOLUME_EVENT, () => seen.push(v.getAttribute(VOLUME_ATTR) + '/' + v.getAttribute(MUTED_ATTR)));
    let changes = 0;
    v.addEventListener('volumechange', () => changes++);
    capture(v, true);
    expect(seen).toEqual(['0.7/0']); // seeded from the element
    v.volume = 0.2;
    v.muted = true;
    expect(v.volume).toBe(0.2);
    expect(v.muted).toBe(true);
    expect(changes).toBe(2);
    expect(seen.at(-1)).toBe('0.2/1');
    expect(() => (v.volume = 2)).toThrow();
    capture(v, false);
    expect(v.volume).toBe(0.2);
    expect(v.muted).toBe(true);
    v.volume = 0.5; // native again
    expect(v.volume).toBe(0.5);
  });
});
