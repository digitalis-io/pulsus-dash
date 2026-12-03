/**
 * The page's wiring of the range store's context gate (#562, ADR-0075): the foreground (any panel
 * or Explore query fetching) into the store, the arming gestures of the zoom-out ladder, and the
 * gate's state as attributes on the root element for the e2e tests and the load measurement.
 */
import type { Query, QueryClient } from '@tanstack/react-query';
import { windowKeyAction } from '../state/useWindowKeys';
import type { RangeStore } from './rangeStore';

/** A panel's (`['data', 'panel', …]`) or Explore's (`['data', 'explore', …]`) query, fetching. */
const foreground = (q: Query): boolean =>
  q.queryKey[0] === 'data' &&
  (q.queryKey[1] === 'panel' || q.queryKey[1] === 'explore') &&
  q.state.fetchStatus === 'fetching';

/**
 * `store.setForeground(n > 0)`, where n counts the queries with key[0] 'data', key[1] 'panel' or
 * 'explore' and fetchStatus 'fetching' (`['data', 'events', …]` never counts). Called once at
 * start and then at most once per microtask after query-cache events. Returns unsubscribe.
 */
export function watchForeground(
  qc: QueryClient,
  store: Pick<RangeStore, 'setForeground'>,
): () => void {
  const cache = qc.getQueryCache();
  let queued = false;
  let live = true;
  const check = (): void => {
    queued = false;
    if (!live) return;
    store.setForeground(cache.getAll().some(foreground));
  };
  check();
  const unsubscribe = cache.subscribe(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(check);
  });
  return () => {
    live = false;
    unsubscribe();
  };
}

const inChartFrame = (t: EventTarget | null): boolean =>
  t instanceof Element && t.closest('[data-chart-frame]') !== null;

/**
 * The ladder's arming gestures: a pointer press inside a chart frame (`[data-chart-frame]`), a
 * zoom wheel inside one (with Alt, Meta or Ctrl), or a window key (`[ ] - =`, INT-032).
 */
export function armingEvent(e: Event): boolean {
  switch (e.type) {
    case 'pointerdown':
      return inChartFrame(e.target);
    case 'wheel': {
      const w = e as WheelEvent;
      return (w.altKey || w.metaKey || w.ctrlKey) && inChartFrame(e.target);
    }
    case 'keydown':
      return windowKeyAction(e as KeyboardEvent) !== null;
    default:
      return false;
  }
}

const ARMING_TYPES = ['pointerdown', 'wheel', 'keydown'] as const;

/** Capture-phase, passive listeners on `doc` for the arming gestures → `armLadder()`. */
export function armOnGesture(doc: Document, store: Pick<RangeStore, 'armLadder'>): () => void {
  const onEvent = (e: Event): void => {
    if (armingEvent(e)) store.armLadder();
  };
  for (const t of ARMING_TYPES) doc.addEventListener(t, onEvent, { capture: true, passive: true });
  return () => {
    for (const t of ARMING_TYPES) doc.removeEventListener(t, onEvent, { capture: true });
  };
}

/**
 * Mirrors `store.context()` on `el`: `data-range-context` "held" | "open" and `data-range-ladder`
 * "off" | "armed". Returns the cleanup, which removes both.
 */
export function markContext(
  store: Pick<RangeStore, 'context' | 'onContext'>,
  el: HTMLElement,
): () => void {
  const mark = (): void => {
    const c = store.context();
    el.dataset['rangeContext'] = c.open ? 'open' : 'held';
    el.dataset['rangeLadder'] = c.ladder ? 'armed' : 'off';
  };
  mark();
  const off = store.onContext(mark);
  return () => {
    off();
    delete el.dataset['rangeContext'];
    delete el.dataset['rangeLadder'];
  };
}
