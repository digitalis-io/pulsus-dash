/**
 * The log list's scroller input (plan #66 Part B §4.5), moved out of `LogStream`: the reader's
 * scroll direction, from the change of `scrollTop` in each scroll event that no programmatic write
 * made and from wheel, key and touch input; and whether a touch is down, which holds every
 * re-slice until it ends. Both follow the mounted scroller element.
 */
import { useEffect, type RefObject } from 'react';

export function useScrollerInput(
  scrollerEl: HTMLDivElement | null,
  /** The offset of the last programmatic write: its scroll event is not the reader's. */
  programmaticRef: RefObject<number | null>,
  setDirection: (dir: 'down' | 'up') => void,
  setTouching: (on: boolean) => void,
): void {
  // The reader's scroll direction: from the change of `scrollTop` in each scroll event that no
  // programmatic write made (so a scrollbar drag counts), and from wheel, key and touch input,
  // which also count at an edge, where nothing scrolls. The tail prefetches unless the reader last
  // moved up, the head (an evicted page) only after the reader moved up, so loads at the two ends
  // never evict each other's pages in turn.
  useEffect(() => {
    const scroller = scrollerEl;
    if (scroller === null) return undefined;
    let prevTop = scroller.scrollTop;
    let touchY: number | null = null;
    const set = (down: boolean) => {
      setDirection(down ? 'down' : 'up');
    };
    const onScroll = () => {
      const top = scroller.scrollTop;
      const written = programmaticRef.current;
      if (written !== null && Math.abs(top - written) < 1) {
        programmaticRef.current = null;
      } else if (Math.abs(top - prevTop) >= 1) {
        set(top > prevTop);
      }
      prevTop = top;
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY !== 0) set(e.deltaY > 0);
    };
    const onKey = (e: KeyboardEvent) => {
      if (['ArrowDown', 'PageDown', 'End', ' '].includes(e.key)) set(true);
      else if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) set(false);
    };
    const onTouchStart = (e: TouchEvent) => {
      touchY = e.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (y === undefined || touchY === null || y === touchY) return;
      // A finger moving up scrolls the list down.
      set(y < touchY);
      touchY = y;
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('wheel', onWheel, { passive: true });
    scroller.addEventListener('keydown', onKey);
    scroller.addEventListener('touchstart', onTouchStart, { passive: true });
    scroller.addEventListener('touchmove', onTouchMove, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', onWheel);
      scroller.removeEventListener('keydown', onKey);
      scroller.removeEventListener('touchstart', onTouchStart);
      scroller.removeEventListener('touchmove', onTouchMove);
    };
  }, [scrollerEl, programmaticRef, setDirection]);

  // A touch down holds every re-slice until it ends (§4.5 "at rest"), on whichever scroller is
  // mounted.
  useEffect(() => {
    const scroller = scrollerEl;
    if (scroller === null) return undefined;
    const down = () => {
      setTouching(true);
    };
    const up = (e: TouchEvent) => {
      if (e.touches.length === 0) setTouching(false);
    };
    scroller.addEventListener('touchstart', down, { passive: true });
    scroller.addEventListener('touchend', up, { passive: true });
    scroller.addEventListener('touchcancel', up, { passive: true });
    return () => {
      scroller.removeEventListener('touchstart', down);
      scroller.removeEventListener('touchend', up);
      scroller.removeEventListener('touchcancel', up);
    };
  }, [scrollerEl, setTouching]);
}
