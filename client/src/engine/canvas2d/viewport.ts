/**
 * The Canvas 2D frames' viewport watch (#296): whether a frame's canvas is in the viewport.
 * Stub: reports nothing.
 */

/** Calls `cb` with whether `el` intersects the viewport, on every change; returns the unwatch. */
export type ViewportWatch = (el: Element, cb: (inView: boolean) => void) => () => void;

/** No viewport reports. */
export const NO_VIEWPORT: ViewportWatch = () => () => undefined;

/** One IntersectionObserver for every target (stub). */
export function viewportWatch(_io: typeof IntersectionObserver | undefined): ViewportWatch {
  return NO_VIEWPORT;
}

/** The page's watch (stub). */
export function pageViewport(): ViewportWatch {
  return NO_VIEWPORT;
}
