/**
 * The log list's scrollbar with the minimap off (T26-065, #379): a 12 px column at the inline end
 * with a 6 px track and a thumb of at least 24 px, both over the row fraction, so unknown heights
 * never move the thumb. A thumb drag seeks at most once a frame; a press on the track pages
 * towards the pointer. Hidden from assistive technology (the keys are the accessible form); placed
 * through CSSOM by `place` (T08-023).
 */
import {
  memo,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type JSX,
  type PointerEvent,
  type Ref,
} from 'react';
import { cx } from '../kit/cx';
import type { LogView } from './useLogWindow';
import { THUMB_MIN_PX } from './viewport';
import styles from './LogScrollbar.module.css';

export interface LogScrollbarHandle {
  place(v: LogView): void;
}

export interface LogScrollbarProps {
  /** A row fraction from the thumb (at most once a frame). */
  readonly onSeek: (f: number) => void;
  readonly onPage: (dir: 1 | -1) => void;
  /** Any press: the list's motion stops. */
  readonly onPress: () => void;
  readonly inert?: boolean;
  readonly ref?: Ref<LogScrollbarHandle>;
}

interface Thumb {
  readonly top: number;
  readonly h: number;
  readonly track: number;
  readonly fractionEnd: number;
}

function LogScrollbarImpl(props: LogScrollbarProps): JSX.Element {
  const { onSeek, onPage, onPress, inert = false, ref } = props;
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const thumb = useRef<Thumb>({ top: 0, h: 0, track: 0, fractionEnd: 0 });
  const drag = useRef<{ id: number; grab: number } | null>(null);
  /** The track's height, read on mount and resize only: a move never forces a layout. */
  const trackPx = useRef(0);
  const lastView = useRef<LogView | null>(null);
  const pendingY = useRef(0);
  const raf = useRef(0);

  const placeThumb = (v: LogView): void => {
    lastView.current = v;
    const el = thumbRef.current;
    if (el === null) return;
    const th = trackPx.current;
    const h = Math.min(th, Math.max(THUMB_MIN_PX, v.n > 0 ? (th * v.visible) / v.n : th));
    const top = (v.fractionEnd > 0 ? Math.min(1, v.fraction / v.fractionEnd) : 0) * (th - h);
    const t = thumb.current;
    if (t.top !== top) el.style.transform = `translateY(${String(top)}px)`;
    if (t.h !== h) el.style.height = `${String(h)}px`;
    thumb.current = { top, h, track: th, fractionEnd: v.fractionEnd };
  };
  const placeRef = useRef(placeThumb);
  useLayoutEffect(() => {
    placeRef.current = placeThumb;
  });
  useImperativeHandle(
    ref,
    () => ({
      place(v: LogView) {
        placeRef.current(v);
      },
    }),
    [],
  );

  // The track's height, now and on every resize; the thumb follows.
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (track === null) return undefined;
    const read = (): void => {
      trackPx.current = track.clientHeight;
      const v = lastView.current;
      if (v !== null) placeRef.current(v);
    };
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const o = new ResizeObserver(read);
    o.observe(track);
    return () => {
      o.disconnect();
    };
  }, []);

  const yOf = (e: PointerEvent<HTMLDivElement>): number =>
    e.clientY - e.currentTarget.getBoundingClientRect().top;

  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    onPress();
    const y = yOf(e);
    const t = thumb.current;
    if (y >= t.top && y < t.top + t.h) {
      // Absent in some test environments.
      const target: { setPointerCapture?: (id: number) => void } = e.currentTarget;
      target.setPointerCapture?.(e.pointerId);
      drag.current = { id: e.pointerId, grab: y - t.top };
      return;
    }
    onPage(y < t.top ? -1 : 1);
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const d = drag.current;
    if (d === null || e.pointerId !== d.id) return;
    pendingY.current = yOf(e);
    if (raf.current !== 0) return;
    raf.current = requestAnimationFrame(() => {
      raf.current = 0;
      const t = thumb.current;
      const room = t.track - t.h;
      const f = room > 0 ? Math.min(1, Math.max(0, (pendingY.current - d.grab) / room)) : 0;
      onSeek(f * t.fractionEnd);
    });
  };

  const onPointerEnd = (e: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.id === e.pointerId) drag.current = null;
  };

  return (
    <div className={cx(styles['column'])} data-log-scrollbar="" aria-hidden="true" inert={inert}>
      <div
        ref={trackRef}
        className={cx(styles['track'])}
        data-log-scrollbar-track=""
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onLostPointerCapture={onPointerEnd}
      >
        <div ref={thumbRef} className={cx(styles['thumb'])} data-log-scrollbar-thumb="" />
      </div>
    </div>
  );
}

/** Re-renders only on its own props: moves reach the thumb through `place`. */
export const LogScrollbar = memo(LogScrollbarImpl);
