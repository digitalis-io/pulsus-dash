import { useLayoutEffect, useState, type RefObject } from 'react';

/** The width of an element, `fallback` until it has one. */
export function useWidth(ref: RefObject<HTMLElement | null>, fallback: number): number {
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return undefined;
    const read = (): void => {
      if (el.clientWidth > 0) setWidth(el.clientWidth);
    };
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const o = new ResizeObserver(read);
    o.observe(el);
    return () => {
      o.disconnect();
    };
  }, [ref]);
  return width;
}
