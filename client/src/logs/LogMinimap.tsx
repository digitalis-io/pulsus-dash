/**
 * The log minimap column (T26-001 to T26-005, T26-011): at the list body's inline end, the
 * Previous error and Next error buttons over a strip that maps the whole shown list. The strip is
 * a Canvas 2D drawing of the error density per bin (`minimap.ts`), redrawn at most once per frame
 * and only when the shown list, its size or the theme changes; the viewport box over it is placed
 * through CSSOM by `place` (T08-023), so scrolling moves only the box. A press jumps the list (the
 * row under the pointer centred, or the box dragged by where it was taken), a drag follows at most
 * once per frame. The strip is `aria-hidden` and not a tab stop: the two buttons are its keyboard
 * and screen-reader form.
 */
import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type PointerEvent as ReactPointerEvent,
  type Ref,
} from 'react';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { IconButton } from '../kit/IconButton';
import { motion, size } from '../styles/tokens';
import { useResolvedTheme } from '../theme/useResolvedTheme';
import {
  MINIMAP_MAX_BINS,
  barLength,
  boxOf,
  minimapBins,
  rowAtY,
  type MinimapSource,
} from './minimap';
import styles from './LogMinimap.module.css';

const TRACK_PX = size['log-minimap-track'];
const BOX_MIN_PX = size['log-minimap-box-min'];

export interface LogMinimapHandle {
  /** Places the viewport box over rows [top, top + visible) of the shown list (CSSOM only). */
  place(top: number, visible: number): void;
}

/** Previous or Next error's target: the row, its rank among the shown list's errors and their
 *  count; null when there is none in that direction. */
export interface ErrorStep {
  readonly row: number;
  readonly rank: number;
  readonly total: number;
}

export interface LogMinimapProps {
  /** A new source for each change of the shown list (a page in or out, a filter step): a redraw. */
  readonly source: MinimapSource;
  /** Brings row `i` of the shown list to the top of the viewport. */
  readonly onJump: (i: number) => void;
  /** A primary press on the strip (it stops the wrap re-anchor, T26-003). */
  readonly onPress: () => void;
  /** Previous (−1) or Next (1) error: the target, or null (nothing moves). */
  readonly onErrorStep: (dir: 1 | -1, step: ErrorStep | null) => void;
  /** The column fades in (the minimap was turned on, not mounted with the list). */
  readonly fadeIn: boolean;
  /** Patterns lies over the body (T26-040): the column stays mounted, inert and hidden. */
  readonly inert?: boolean;
  readonly ref?: Ref<LogMinimapHandle>;
}

interface Drag {
  readonly pointerId: number;
  /** Rows between the pointer's row and the top row, kept while dragging. */
  readonly offset: number;
}

const FORCED = '(forced-colors: active)';

function forcedNow(): boolean {
  return typeof globalThis.matchMedia === 'function' && globalThis.matchMedia(FORCED).matches;
}

/** Forced colours as state, following the query's `change` (a redraw: bars are `CanvasText`). */
function useForcedColours(): boolean {
  const [forced, setForced] = useState(forcedNow);
  useEffect(() => {
    if (typeof globalThis.matchMedia !== 'function') return undefined;
    const list = globalThis.matchMedia(FORCED);
    const on = (): void => {
      setForced(list.matches);
    };
    list.addEventListener('change', on);
    return () => {
      list.removeEventListener('change', on);
    };
  }, []);
  return forced;
}

function LogMinimapImpl(props: LogMinimapProps): JSX.Element {
  const { source, onJump, onPress, onErrorStep, fadeIn, inert = false, ref } = props;
  const stripRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  /** The last placed view and the strip height it was placed for. */
  const viewRef = useRef({ top: 0, visible: 0 });
  const [heightPx, setHeightPx] = useState(0);
  const heightRef = useRef(0);
  const sourceRef = useRef(source);
  const dragRef = useRef<Drag | null>(null);
  const pendingY = useRef(0);
  const moveRaf = useRef<number | null>(null);
  const glideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const theme = useResolvedTheme();
  const forced = useForcedColours();
  const [canDraw, setCanDraw] = useState(true);

  /** What the box was last placed for: an equal call writes nothing. */
  const placedRef = useRef('');
  const placeBox = useCallback((): void => {
    const el = boxRef.current;
    if (el === null) return;
    const { top, visible } = viewRef.current;
    const n = sourceRef.current.length;
    const h = heightRef.current;
    const key = `${String(top)}/${String(visible)}/${String(n)}/${String(h)}`;
    if (key === placedRef.current) return;
    placedRef.current = key;
    const b = boxOf(top, visible, n, h, BOX_MIN_PX);
    el.style.transform = `translateY(${String(b.y)}px)`;
    el.style.height = `${String(b.h)}px`;
    el.dataset['top'] = String(top);
    el.dataset['visible'] = String(visible);
    el.dataset['n'] = String(n);
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      place(top: number, visible: number) {
        viewRef.current = { top, visible };
        placeBox();
      },
    }),
    [placeBox],
  );

  // The strip's height, then on every resize.
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (strip === null) return undefined;
    const read = (): void => {
      const h = strip.clientHeight;
      heightRef.current = h;
      setHeightPx(h);
      placeBox();
    };
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const o = new ResizeObserver(read);
    o.observe(strip);
    return () => {
      o.disconnect();
    };
  }, [placeBox]);

  // A new shown list re-places the box over its rows.
  useLayoutEffect(() => {
    sourceRef.current = source;
    placeBox();
  }, [source, placeBox]);

  // The strip: at most one draw per frame, on a shown-list, size or theme change only (T26-011).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null || heightPx <= 0) return undefined;
    const raf = requestAnimationFrame(() => {
      const t0 = performance.now();
      const dpr = globalThis.devicePixelRatio > 0 ? globalThis.devicePixelRatio : 1;
      const w = Math.round(TRACK_PX * dpr);
      const h = Math.round(heightPx * dpr);
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (ctx === null || typeof ctx.clearRect !== 'function') {
        // No 2D context (§9): no strip; the buttons stay.
        setCanDraw(false);
        return;
      }
      ctx.clearRect(0, 0, w, h);
      const src = sourceRef.current;
      const bins = minimapBins(src, Math.min(MINIMAP_MAX_BINS, h));
      let dmax = 0;
      for (const d of bins) if (d > dmax) dmax = d;
      if (dmax > 0) {
        ctx.fillStyle = getComputedStyle(canvas).color;
        const count = bins.length;
        for (let b = 0; b < count; b += 1) {
          const len = barLength(bins[b] ?? 0, dmax, TRACK_PX);
          if (len === 0) continue;
          const y0 = Math.floor((b * h) / count);
          const y1 = Math.max(y0 + 1, Math.floor(((b + 1) * h) / count));
          ctx.fillRect(0, y0, Math.round(len * dpr), y1 - y0);
        }
      }
      canvas.dataset['drawMs'] = (performance.now() - t0).toFixed(2);
      canvas.dataset['draws'] = String(Number(canvas.dataset['draws'] ?? '0') + 1);
    });
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [source, heightPx, theme, forced]);

  useEffect(
    () => () => {
      if (moveRaf.current !== null) cancelAnimationFrame(moveRaf.current);
      if (glideTimer.current !== null) clearTimeout(glideTimer.current);
    },
    [],
  );

  /** A press or a button's jump glides the box over `motion.fast` (transform only; the CSS has
   *  no transition under reduced motion). */
  const glide = (on: boolean): void => {
    const el = boxRef.current;
    if (el === null) return;
    if (glideTimer.current !== null) clearTimeout(glideTimer.current);
    glideTimer.current = null;
    if (!on) {
      delete el.dataset['glide'];
      return;
    }
    el.dataset['glide'] = '';
    glideTimer.current = setTimeout(() => {
      glideTimer.current = null;
      delete el.dataset['glide'];
    }, motion.fast);
  };

  const jumpTo = (row: number): void => {
    const n = sourceRef.current.length;
    if (n <= 0) return;
    const i = Math.min(Math.max(row, 0), n - 1);
    if (i === viewRef.current.top) return;
    onJump(i);
  };

  const yOf = (e: ReactPointerEvent<HTMLDivElement>): number =>
    e.clientY - e.currentTarget.getBoundingClientRect().top;

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    onPress();
    const n = sourceRef.current.length;
    const h = heightRef.current;
    if (n <= 0 || h <= 0) return;
    // Absent in some test environments.
    const target: { setPointerCapture?: (id: number) => void } = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    const y = yOf(e);
    const { top, visible } = viewRef.current;
    const row = rowAtY(y, h, n);
    const b = boxOf(top, visible, n, h, BOX_MIN_PX);
    const onBox = y >= b.y && y < b.y + b.h;
    const offset = onBox ? row - top : Math.floor(visible / 2);
    dragRef.current = { pointerId: e.pointerId, offset };
    if (!onBox) {
      glide(true);
      jumpTo(row - offset);
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (d === null || e.pointerId !== d.pointerId) return;
    if (e.buttons === 0) {
      dragRef.current = null;
      return;
    }
    pendingY.current = yOf(e);
    if (moveRaf.current !== null) return;
    moveRaf.current = requestAnimationFrame(() => {
      moveRaf.current = null;
      glide(false);
      // At or past the strip's ends the list goes to its first or last row, as a scrollbar's
      // thumb does (T26-065, #379), whatever the pointer's row offset in the box.
      const y = pendingY.current;
      const h = heightRef.current;
      const n = sourceRef.current.length;
      jumpTo(y <= 0 ? 0 : y >= h - 1 ? n - 1 : rowAtY(y, h, n) - d.offset);
    });
  };

  const onPointerEnd = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRef.current?.pointerId === e.pointerId) dragRef.current = null;
  };

  const n = source.length;
  const total = n > 0 ? source.errorsIn(0, n) : 0;
  const step = (dir: 1 | -1): void => {
    const src = sourceRef.current;
    const top = viewRef.current.top;
    const row = dir === 1 ? src.nextError(top + 1, 1) : top > 0 ? src.nextError(top - 1, -1) : null;
    if (row === null) {
      onErrorStep(dir, null);
      return;
    }
    glide(true);
    onErrorStep(dir, { row, rank: src.errorsIn(0, row) + 1, total: src.errorsIn(0, src.length) });
  };

  return (
    <div
      className={cx(styles['column'])}
      data-log-minimap=""
      data-fade={fadeIn ? '' : undefined}
      inert={inert}
    >
      <IconButton
        icon="chevron-up"
        aria-label={t('logs.minimap.previous')}
        className={cx(styles['button'], styles['glyph'])}
        isDisabled={total === 0}
        onPress={() => {
          step(-1);
        }}
      />
      <IconButton
        icon="chevron-down"
        aria-label={t('logs.minimap.next')}
        className={cx(styles['button'], styles['glyph'])}
        isDisabled={total === 0}
        onPress={() => {
          step(1);
        }}
      />
      <div
        ref={stripRef}
        className={cx(styles['strip'])}
        data-log-minimap-strip=""
        aria-hidden="true"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onLostPointerCapture={onPointerEnd}
      >
        <div className={cx(styles['track'])} data-log-minimap-track="">
          <div ref={boxRef} className={cx(styles['box'])} data-log-minimap-box="" />
          {canDraw && (
            <canvas ref={canvasRef} className={cx(styles['canvas'])} data-log-minimap-canvas="" />
          )}
        </div>
      </div>
    </div>
  );
}

/** Re-renders only on its own props: the list's scroll renders reach the box through `place`. */
export const LogMinimap = memo(LogMinimapImpl);
