import { useLayoutEffect, useState, type RefObject } from 'react';

const exact = (w: number): number => w;

/**
 * The width of an element, `fallback` until it has one. `round` (a function of the module) says what of it counts: another width
 * that is rounded to the same renders nothing.
 */
export function useWidth(
  ref: RefObject<HTMLElement | null>,
  fallback: number,
  round: (width: number) => number = exact,
): number {
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return undefined;
    const read = (): void => {
      if (el.clientWidth > 0) setWidth(round(el.clientWidth));
    };
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const o = new ResizeObserver(read);
    o.observe(el);
    return () => {
      o.disconnect();
    };
  }, [ref, round]);
  return width;
}
