/**
 * The board's shared viewport tracker (plan #64 §3.4, A.14; T07-012 v1): one IntersectionObserver
 * for every panel of the board (root the viewport, since the document scrolls; `rootMargin` 0, so
 * nothing is prefetched). Where the browser has no IntersectionObserver every panel is visible.
 */
import { useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { ALWAYS_VISIBLE_TRACKER, BoardRunContext } from './boardRunContext';

export interface VisibilityTracker {
  /** Calls `cb` on every change; `true` at once when IntersectionObserver is absent or the element is already in the viewport (#649). */
  observe(el: Element, cb: (visible: boolean) => void): () => void;
  disconnect(): void;
}

/** Every target visible at once: no IntersectionObserver. */
export const ALWAYS_VISIBLE: VisibilityTracker = ALWAYS_VISIBLE_TRACKER;

/** Whether `el`'s box (not empty) overlaps the viewport now: a layout read. */
function inViewport(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  return r.top < vh && r.bottom > 0 && r.left < vw && r.right > 0;
}

export interface TrackerOptions {
  /** The observer's `rootMargin`: '0px' (the viewport itself) by default. */
  readonly rootMargin?: string;
  /** Report an element already in the viewport at once (#649); true by default. */
  readonly seed?: boolean;
}

/**
 * One IntersectionObserver: root null (the viewport), threshold 0, rootMargin '0px' unless given
 * (the board grid's near tracker watches a margin around the viewport, #652).
 */
export function createVisibilityTracker(opts: TrackerOptions = {}): VisibilityTracker {
  const seed = opts.seed ?? true;
  const IO = (globalThis as { IntersectionObserver?: typeof IntersectionObserver })
    .IntersectionObserver;
  if (typeof IO !== 'function') return ALWAYS_VISIBLE;
  const targets = new Map<Element, (visible: boolean) => void>();
  const io = new IO(
    (entries) => {
      for (const e of entries) targets.get(e.target)?.(e.isIntersecting);
    },
    { root: null, rootMargin: opts.rootMargin ?? '0px', threshold: 0 },
  );
  return {
    observe(el, cb) {
      targets.set(el, cb);
      io.observe(el);
      // #649: an element already in the viewport is reported at once, so a panel in view runs on
      // the render after it mounts rather than a frame later, at the observer's first report (which
      // follows, as every change does). An element with no box waits for the observer.
      if (seed && inViewport(el)) cb(true);
      return () => {
        if (targets.get(el) === cb) targets.delete(el);
        io.unobserve(el);
      };
    },
    disconnect() {
      targets.clear();
      io.disconnect();
    },
  };
}

/** false until the first report; true when the observer is absent. */
export function useInViewport(el: Element | null): boolean {
  const { visibility } = useContext(BoardRunContext);
  const [visible, setVisible] = useState(false);
  // A layout effect (#649): the tracker's report for a panel already in view lands before paint.
  useLayoutEffect(() => {
    if (el === null) return;
    return visibility.observe(el, setVisible);
  }, [el, visibility]);
  return visible;
}

/**
 * `useInViewport` for an element attached through a ref callback (#649): the element is observed as
 * it attaches, in the commit, so the seed of a panel already in view lands in the same synchronous
 * re-render as its other mount-time measures (its width) rather than one render later. Detaching
 * (or unmounting: React calls the callback with null) stops the observation.
 */
export function useInViewportRef(): readonly [(el: Element | null) => void, boolean] {
  const { visibility } = useContext(BoardRunContext);
  const [visible, setVisible] = useState(false);
  const off = useRef<(() => void) | null>(null);
  const attach = useCallback(
    (el: Element | null): void => {
      off.current?.();
      off.current = el === null ? null : visibility.observe(el, setVisible);
    },
    [visibility],
  );
  return [attach, visible] as const;
}
