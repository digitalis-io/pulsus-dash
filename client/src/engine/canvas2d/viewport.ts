/**
 * The Canvas 2D frames' viewport watch (#296): whether a frame's visible canvas intersects the
 * viewport. One IntersectionObserver per page (root the viewport, `rootMargin` 0, threshold 0) for
 * every frame's canvas, created with the first frame. A frame repaints when its canvas comes back
 * into view: a browser may drop an off-screen canvas's bitmap (or the detached layer's) with no
 * context event, and a frame whose inputs did not change draws nothing otherwise.
 *
 * It is not the board's panel tracker (`boards/visibility.ts`, T07-012), which decides runs: this
 * one serves every Canvas 2D frame on any page (boards, Explore, full screen) and only repaints.
 * Without IntersectionObserver nothing is reported and nothing repaints on scroll.
 */

/** Calls `cb` with whether `el` intersects the viewport, on every change; returns the unwatch. */
export type ViewportWatch = (el: Element, cb: (inView: boolean) => void) => () => void;

/** No viewport reports. */
export const NO_VIEWPORT: ViewportWatch = () => () => undefined;

/** One observer of `IO` for every watched element; no reports without `IO`. */
export function viewportWatch(IO: typeof IntersectionObserver | undefined): ViewportWatch {
  if (typeof IO !== 'function') return NO_VIEWPORT;
  const targets = new Map<Element, (inView: boolean) => void>();
  let io: IntersectionObserver | null = null;
  return (el, cb) => {
    io ??= new IO(
      (entries) => {
        for (const e of entries) targets.get(e.target)?.(e.isIntersecting);
      },
      { root: null, rootMargin: '0px', threshold: 0 },
    );
    const observer = io;
    targets.set(el, cb);
    observer.observe(el);
    return () => {
      if (targets.get(el) !== cb) return;
      targets.delete(el);
      observer.unobserve(el);
    };
  };
}

let page: ViewportWatch | null = null;

/** The page's watch: one IntersectionObserver, created with the first frame. */
export function pageViewport(): ViewportWatch {
  page ??= viewportWatch(
    (globalThis as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver,
  );
  return page;
}
