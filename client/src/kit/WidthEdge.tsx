/**
 * The edge of a column that can be dragged (an APG window splitter: ←/→ by 8 px, with Shift by 32 px, Home and End). A double
 * click or Enter is the owner's: between the person's own width and the one that shows every name whole. The left menu and the
 * lists of the query pages have it. It stands in the column, whose place has to be `relative`. `isHeight`: the lower edge of an
 * area, ↑/↓, as under the boards in the menu.
 */
import { useRef, type JSX } from 'react';
import { cx } from './cx';
import styles from './WidthEdge.module.css';

const STEP = 8;
const LONG_STEP = 32;

export interface WidthEdgeProps {
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  /** It moves up and down: all that is said of widths here is the height of the area then. */
  readonly isHeight?: boolean;
  /** The column. */
  readonly of: (edge: Element) => Element | null;
  /** Beside the column, in the gap behind it, and not on its last pixels. */
  readonly isBeside?: boolean;
  /** While it is dragged: the width by the pointer, not yet held to `min` and `max`. */
  readonly onDrag: (px: number) => void;
  /** The pointer let go there; null: it never moved. */
  readonly onDrop: (px: number | null) => void;
  readonly onCancel: () => void;
  readonly onKey: (px: number) => void;
  readonly onSwitch: () => void;
}

export function WidthEdge(p: WidthEdgeProps): JSX.Element {
  /** While it is dragged: the pointer's distance from the edge, and the width once it moved. */
  const grab = useRef<{ readonly off: number; to: number | null } | null>(null);
  const isHeight = p.isHeight === true;
  const at = (e: { readonly clientX: number; readonly clientY: number }): number =>
    isHeight ? e.clientY : e.clientX;
  const widthAt = (edge: Element, to: number): number => {
    const box = p.of(edge)?.getBoundingClientRect();
    return to - ((isHeight ? box?.top : box?.left) ?? 0);
  };
  return (
    // A window splitter is focusable (APG): its keys move it.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      role="separator"
      aria-orientation={isHeight ? 'horizontal' : 'vertical'}
      aria-label={p.label}
      aria-valuenow={p.value}
      aria-valuemin={p.min}
      aria-valuemax={p.max}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      className={cx(
        styles['edge'],
        p.isBeside === true && styles['beside'],
        isHeight && styles['under'],
      )}
      onDoubleClick={p.onSwitch}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        const box = p.of(e.currentTarget)?.getBoundingClientRect();
        grab.current = { off: ((isHeight ? box?.bottom : box?.right) ?? at(e)) - at(e), to: null };
      }}
      onPointerMove={(e) => {
        const g = grab.current;
        if (g === null) return;
        const px = widthAt(e.currentTarget, at(e) + g.off);
        // Beyond a bound nothing changes, and no drag begins.
        const held = Math.round(Math.min(p.max, Math.max(p.min, px)));
        if (g.to === null && held === p.value) return;
        e.currentTarget.setAttribute('data-dragging', '');
        g.to = px;
        p.onDrag(px);
      }}
      onPointerUp={(e) => {
        const g = grab.current;
        grab.current = null;
        e.currentTarget.removeAttribute('data-dragging');
        if (g !== null) p.onDrop(g.to === null ? null : widthAt(e.currentTarget, at(e)));
      }}
      onPointerCancel={(e) => {
        grab.current = null;
        e.currentTarget.removeAttribute('data-dragging');
        p.onCancel();
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? LONG_STEP : STEP;
        const to =
          e.key === (isHeight ? 'ArrowDown' : 'ArrowRight')
            ? p.value + step
            : e.key === (isHeight ? 'ArrowUp' : 'ArrowLeft')
              ? p.value - step
              : e.key === 'Home'
                ? p.min
                : e.key === 'End'
                  ? p.max
                  : null;
        if (to === null && e.key !== 'Enter') return;
        e.preventDefault();
        e.stopPropagation();
        if (to === null) p.onSwitch();
        else p.onKey(to);
      }}
    />
  );
}
