/**
 * The tree's own scrolling area (#877): rows fade into the menu at an edge with more rows beyond it,
 * and a thin thumb over the menu's margin shows where the list is while the pointer is there or it
 * scrolls. The thumb takes no space, so rows keep their width; it can be dragged. The keyboard
 * scrolls by moving over the rows. `pinned` stands over the lower edge while Personal's own row is below
 * it (#879), so both areas are always in sight.
 */
import { useCallback, useLayoutEffect, useRef, type PointerEvent, type ReactNode } from 'react';
import { cx } from '../../kit/cx';
import styles from './TreeScroller.module.css';

/** The thumb stays after the last scroll for this long. */
const THUMB_LINGER_MS = 900;
/** The shortest thumb, in px. */
const THUMB_MIN = 24;

/** Personal's own row. */
const PINNED = '[data-area="personal"] > [data-tree-row]';

export function TreeScroller({ children, pinned }: { children: ReactNode; pinned: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLSpanElement>(null);
  const drag = useRef<{ readonly y: number; readonly top: number } | null>(null);

  const measure = useCallback((): void => {
    const [b, a, t] = [box.current, area.current, thumb.current];
    if (b === null || a === null || t === null) return;
    const [shown, all, top] = [a.clientHeight, a.scrollHeight, a.scrollTop];
    b.toggleAttribute('data-above', top > 0);
    b.toggleAttribute('data-below', top + shown < all - 1);
    const own = a.querySelector(PINNED)?.getBoundingClientRect().bottom ?? 0;
    b.toggleAttribute('data-pinned', own > a.getBoundingClientRect().bottom + 1);
    const size = Math.max(THUMB_MIN, (shown * shown) / Math.max(all, 1));
    // On the thumb, not the box: a property that changes there restyles every row.
    t.style.setProperty('--thumb-size', String(size));
    t.style.setProperty('--thumb-at', String((top / Math.max(all - shown, 1)) * (shown - size)));
  }, []);

  useLayoutEffect(() => {
    const [b, a] = [box.current, area.current];
    if (b === null || a === null) return undefined;
    let linger = 0;
    const onScroll = (): void => {
      measure();
      b.setAttribute('data-scrolling', '');
      window.clearTimeout(linger);
      linger = window.setTimeout(() => {
        b.removeAttribute('data-scrolling');
      }, THUMB_LINGER_MS);
    };
    a.addEventListener('scroll', onScroll, { passive: true });
    measure();
    const sizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    sizes?.observe(a);
    if (a.firstElementChild !== null) sizes?.observe(a.firstElementChild);
    return () => {
      window.clearTimeout(linger);
      a.removeEventListener('scroll', onScroll);
      sizes?.disconnect();
    };
  }, [measure]);

  const onDown = (e: PointerEvent<HTMLSpanElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, top: area.current?.scrollTop ?? 0 };
  };
  const onMove = (e: PointerEvent<HTMLSpanElement>): void => {
    const a = area.current;
    if (drag.current === null || a === null) return;
    const track = a.clientHeight - e.currentTarget.offsetHeight;
    a.scrollTop =
      drag.current.top +
      ((e.clientY - drag.current.y) * (a.scrollHeight - a.clientHeight)) / Math.max(track, 1);
  };
  const onUp = (): void => {
    drag.current = null;
  };
  return (
    <div ref={box} className={cx(styles['box'])}>
      <div ref={area} className={cx(styles['area'])} data-tree-area="">
        <div>{children}</div>
      </div>
      {pinned}
      <span
        ref={thumb}
        className={cx(styles['thumb'])}
        aria-hidden="true"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      />
    </div>
  );
}
