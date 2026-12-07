/**
 * The content width of an element in whole CSS px, through one `ResizeObserver` per attached
 * element (plan #63 Part C §3.1); `null` before the first measure and for a width of 0. The
 * observer is disconnected when the element detaches or the component unmounts.
 *
 * The first measure is taken as the element attaches (#649): its border box less its padding,
 * borders and scrollbar, rounded as the observer's content rect is. The update lands in the same
 * commit's synchronous re-render, so a board panel plans its query without waiting a frame for the
 * observer's first report; the observer's reports follow it.
 */
import { useCallback, useState, type RefCallback } from 'react';

/** The content-box width of `el` now (a layout read), rounded; 0 when it has none. */
export function contentWidth(el: HTMLElement): number {
  const cs = getComputedStyle(el);
  const px = (v: string | undefined): number => {
    const n = parseFloat(v ?? '');
    return Number.isFinite(n) ? n : 0;
  };
  const borders = px(cs.borderLeftWidth) + px(cs.borderRightWidth);
  const scrollbar = Math.max(0, el.offsetWidth - el.clientWidth - borders);
  const w =
    el.getBoundingClientRect().width -
    px(cs.paddingLeft) -
    px(cs.paddingRight) -
    borders -
    scrollbar;
  return Math.max(0, Math.round(w));
}

export function useElementWidth<T extends HTMLElement>(): readonly [RefCallback<T>, number | null] {
  const [width, setWidth] = useState<number | null>(null);
  const ref = useCallback((el: T | null) => {
    if (el === null) return;
    const w0 = contentWidth(el);
    if (w0 > 0) setWidth(w0);
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect.width ?? 0);
      setWidth(w === 0 ? null : w);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      setWidth(null);
    };
  }, []);
  return [ref, width] as const;
}
