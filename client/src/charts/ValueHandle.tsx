/**
 * The one value gesture of the chart (#673 §3.4; VIZ-059, ALR-095): a line at a value with a notch
 * (the slider) and a chip, dragged with the pointer or moved with keys. The alert line of a rule
 * (`alert`: solid, filled notch) and a display threshold's handle (`display`: a dashed ghost and a
 * hollow notch) share it.
 *
 * - Keys: ↑/↓ step exactly 1 % of the axis span (Shift 10 %), clamped to the axis (`stepValue`);
 *   each key is live and, unless `commitOnKey` is false, committed; Enter commits.
 * - Pointer: a drag captures the pointer; each move is `snap(yToValue(y))`, reported live; the
 *   release commits once; Esc during a drag cancels it back to `value`.
 * - Once per animation frame the handle writes its position, chip and `aria-valuenow` /
 *   `aria-valuetext` of the live value through CSSOM (T01-010): a move renders no React state.
 *
 * The axis is never changed by the handle; a value off it is pinned at the plot's edge.
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import type { AxisScale, FrameSummary, ThresholdState } from '../engine/api';
import { cx } from '../kit/cx';
import { StateEncoding } from '../theme/stateEncoding';
import { font, space } from '../styles/tokens';
import styles from './ValueHandle.module.css';
import { snap, stepValue, valueToY, yToValue } from './valueY';

export interface ValueHandleProps {
  readonly kind: 'alert' | 'display';
  readonly health: ThresholdState;
  readonly value: number;
  readonly summary: FrameSummary;
  readonly scale: AxisScale;
  /** The slider's accessible name. */
  readonly label: string;
  /** The chip's and `aria-valuetext`'s text of a value. */
  readonly text: (v: number) => string;
  /** Every pointer move and key: no React state. */
  readonly onLive: (v: number) => void;
  /** The release of a drag, each key (unless `commitOnKey` is false) and Enter. */
  readonly onCommit: (v: number) => void;
  /** Esc during a drag: back to `value`. */
  readonly onCancel?: () => void;
  /** False: keys are live only, Enter commits (a display handle's ghost). Default true. */
  readonly commitOnKey?: boolean;
  /** A new number puts the live value back at `value` (a ghost dropped). */
  readonly reset?: number;
}

const px = (n: number): string => `${String(n)}px`;

export function ValueHandle(p: ValueHandleProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const notchRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLSpanElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  // The live value and the drag: refs, written to the DOM once a frame.
  const live = useRef(p.value);
  const drag = useRef<{ readonly pointer: number } | null>(null);
  const frame = useRef(0);
  const props = useRef(p);
  useLayoutEffect(() => {
    props.current = p;
  });

  const axis = p.summary.valueAxis;
  const min = axis?.min ?? 0;
  const max = axis?.max ?? 0;
  const span = max - min;

  /** Writes the live value: position, ghost, chip and ARIA. */
  const write = (): void => {
    frame.current = 0;
    const { summary, scale, text, kind, value } = props.current;
    const v = live.current;
    const y =
      valueToY(v, summary, scale) ??
      (v > (summary.valueAxis?.max ?? 0) ? summary.plot.y : summary.plot.y + summary.plot.height);
    const root = rootRef.current;
    if (root !== null) {
      root.style.left = px(summary.plot.x);
      root.style.width = px(summary.plot.width);
      root.style.transform = `translateY(${px(y)})`;
    }
    const moved = v !== value;
    if (ghostRef.current !== null) ghostRef.current.hidden = !moved;
    const chip = chipRef.current;
    if (chip !== null) {
      chip.textContent = text(v);
      if (kind === 'display') chip.hidden = !moved && drag.current === null;
    }
    const notch = notchRef.current;
    if (notch !== null) {
      notch.setAttribute('aria-valuenow', String(v));
      notch.setAttribute('aria-valuetext', text(v));
    }
  };
  const schedule = (): void => {
    if (frame.current === 0) frame.current = requestAnimationFrame(write);
  };
  useEffect(
    () => () => {
      if (frame.current !== 0) cancelAnimationFrame(frame.current);
    },
    [],
  );

  // A new committed value or axis: the live value follows unless a drag holds it.
  const lastReset = useRef(p.reset);
  useLayoutEffect(() => {
    if (lastReset.current !== p.reset) {
      lastReset.current = p.reset;
      drag.current = null;
    }
    if (drag.current === null) live.current = p.value;
    write();
  }, [p.value, p.summary, p.scale, p.reset]);

  const moveTo = (v: number): void => {
    live.current = v;
    schedule();
    props.current.onLive(v);
  };

  const valueAt = (clientY: number): number => {
    const host = rootRef.current?.offsetParent ?? rootRef.current?.parentElement ?? null;
    const top = host?.getBoundingClientRect().top ?? 0;
    const { summary, scale } = props.current;
    return snap(yToValue(clientY - top, summary, scale), span);
  };

  const onPointerDown = (e: PointerEvent<HTMLElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    drag.current = { pointer: e.pointerId };
    const t = e.currentTarget;
    if (typeof t.setPointerCapture === 'function') {
      try {
        t.setPointerCapture(e.pointerId);
      } catch {
        // A pointer the browser no longer tracks: the drag still follows its events here.
      }
    }
    notchRef.current?.focus({ preventScroll: true });
  };
  const onPointerMove = (e: PointerEvent<HTMLElement>): void => {
    if (drag.current?.pointer !== e.pointerId) return;
    moveTo(valueAt(e.clientY));
  };
  const onPointerUp = (e: PointerEvent<HTMLElement>): void => {
    if (drag.current?.pointer !== e.pointerId) return;
    drag.current = null;
    schedule();
    props.current.onCommit(live.current);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
    const { onCommit, onCancel, commitOnKey = true } = props.current;
    if (e.key === 'Escape' && drag.current !== null) {
      e.preventDefault();
      e.stopPropagation();
      drag.current = null;
      live.current = props.current.value;
      schedule();
      onCancel?.();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      onCommit(live.current);
      return;
    }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    e.stopPropagation();
    const v = stepValue(live.current, span, e.key === 'ArrowUp' ? 1 : -1, e.shiftKey, min, max);
    moveTo(v);
    if (commitOnKey) onCommit(v);
  };

  const pointer = {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: onPointerUp,
  };
  return (
    <div
      ref={rootRef}
      className={cx(
        styles['handle'],
        p.kind === 'display' && styles['display'],
        StateEncoding[p.health].className,
      )}
      data-value-handle={p.kind}
    >
      {p.kind === 'alert' ? (
        <div className={cx(styles['line'])} data-alert-line="" aria-hidden="true" />
      ) : (
        <div
          ref={ghostRef}
          className={cx(styles['ghost'])}
          data-ghost-line=""
          hidden
          aria-hidden="true"
        />
      )}
      <div className={cx(styles['hit'])} aria-hidden="true" {...pointer} />
      <div
        ref={notchRef}
        className={cx(styles['notch'])}
        role="slider"
        tabIndex={0}
        aria-label={p.label}
        aria-orientation="vertical"
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={p.value}
        aria-valuetext={p.text(p.value)}
        data-handle-notch=""
        onKeyDown={onKeyDown}
        {...pointer}
      />
      <span
        ref={chipRef}
        className={cx(styles['chip'])}
        aria-hidden="true"
        hidden={p.kind === 'display'}
      >
        {p.text(p.value)}
      </span>
    </div>
  );
}

/** A chip button of `StaticValueLine` (#526 part B §3.3): its y, the edge arrow and its action. */
export interface StaticChip {
  /** Its top and its right edge, CSS px in the overlay's box. */
  readonly y: number;
  readonly right: number;
  /** The edge the value is off: up, down, both (a range straddling the plot), or none. */
  readonly arrow: '' | '↑' | '↓' | '↑↓' | '→' | '←' | '←→';
  /** Null: the chip is text, not a button. */
  readonly onPress: (() => void) | null;
  /** The pointer or the focus came to the chip (true) or left it. */
  readonly onOver?: (on: boolean) => void;
}

/**
 * An alert line and its chip at a fixed value, with no slider (#627 §3.5): a rule the viewer
 * cannot change (managed, T11-019) draws its line as the handle does, with nothing focusable.
 * #526 part B §3.3, a board panel's alert line: `off: 'hide'` draws no line for a value off the
 * axis (default `pin`: at the edge); `notch` adds the filled 12 px mark at the plot's right edge (no
 * target); `chip` null draws no chip, and a `StaticChip` a button at its y by the plot's right edge
 * instead of #627's chip at the line (absent).
 */
export function StaticValueLine(p: {
  readonly health: ThresholdState;
  readonly value: number;
  readonly summary: FrameSummary;
  readonly scale: AxisScale;
  readonly text: string;
  readonly off?: 'pin' | 'hide';
  readonly notch?: boolean;
  /** False: only the chip (#793: one of many lines). Absent: the line too. */
  readonly line?: boolean;
  /** The value axis goes along (`x`), as of bars that lie: the line stands. Absent: up. */
  readonly axis?: 'x' | 'y';
  /** An edge in the surface's colour: the line crosses filled bars. */
  readonly cased?: boolean;
  readonly chip?: StaticChip | null;
}): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLButtonElement & HTMLSpanElement>(null);
  const { summary, scale, value, axis } = p;
  const onAxis = valueToY(value, summary, scale);
  const hidden = p.line === false || (onAxis === null && p.off === 'hide');
  const chipY = p.chip?.y ?? null;
  const chipRight = p.chip?.right ?? 0;
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (root !== null) {
      const y =
        valueToY(value, summary, scale) ??
        (value > (summary.valueAxis?.max ?? 0)
          ? summary.plot.y
          : summary.plot.y + summary.plot.height);
      const { plot } = summary;
      if (axis === 'x') {
        const x = plot.x + (1 - (y - plot.y) / plot.height) * plot.width;
        root.style.left = px(0);
        root.style.width = px(plot.height);
        root.style.transformOrigin = '0 0';
        root.style.transform = `translate(${px(x)}, ${px(plot.y)}) rotate(90deg)`;
      } else {
        root.style.left = px(plot.x);
        root.style.width = px(plot.width);
        root.style.transform = `translateY(${px(y)})`;
      }
    }
    const chip = chipRef.current;
    if (chip !== null && chipY !== null) {
      chip.style.left = px(chipRight);
      chip.style.top = px(chipY);
      chip.style.height = px(CHIP_H);
    }
  }, [summary, scale, value, chipY, chipRight, hidden, axis]);
  const line = hidden ? null : (
    <div
      ref={rootRef}
      className={cx(styles['handle'], StateEncoding[p.health].className)}
      data-value-line=""
    >
      <div
        className={cx(styles['line'])}
        data-alert-line=""
        data-cased={p.cased === true ? '' : undefined}
        aria-hidden="true"
      />
      {p.notch === true && (
        <div className={cx(styles['notchMark'])} data-alert-notch="" aria-hidden="true" />
      )}
      {p.chip === undefined && <span className={cx(styles['chip'])}>{p.text}</span>}
    </div>
  );
  if (p.chip === undefined || p.chip === null) return line ?? <></>;
  const { arrow, onPress, onOver } = p.chip;
  const over = (on: boolean) => () => {
    onOver?.(on);
  };
  const chip = {
    ref: chipRef,
    className: cx(
      styles['chipButton'],
      onPress === null && styles['chipText'],
      StateEncoding[p.health].className,
    ),
    'data-alert-chip': '',
    onPointerEnter: over(true),
    onPointerLeave: over(false),
    onFocus: over(true),
    onBlur: over(false),
    children: arrow === '' ? p.text : `${arrow} ${p.text}`,
  };
  return (
    <>
      {line}
      {onPress === null ? <span {...chip} /> : <button type="button" onClick={onPress} {...chip} />}
    </>
  );
}

/** A chip button's height, CSS px: one 11 px line and its padding (#526 part B §4.3). */
export const CHIP_H = Math.ceil(font.size.xs * font.lineHeight.tight) + 2 * space['0-5'];
