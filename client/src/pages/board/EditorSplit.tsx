/**
 * The panel editor's split handles (owner decision 2026-12-01): between the preview and the queries
 * (a horizontal separator: the preview's share of the left column's height) and between the two
 * columns (a vertical separator: the left column's share of the width). Each is an APG window
 * splitter: a focusable `separator` with its value in per cent; a pointer drag moves it, the arrow
 * keys step it by 2 %, Shift+arrows by 10 %, Home and End go to its bounds. The splits are kept for
 * the session (`sessionStorage`, module memory when storage is unavailable), so the next editor
 * opens with them.
 */
import {
  useCallback,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { cx } from '../../kit/cx';
import styles from './Board.module.css';

/** A split: the preview's share of the left column, and the left column's share of the width. */
export interface EditorSplits {
  readonly preview: number;
  readonly main: number;
}

export const DEFAULT_SPLITS: EditorSplits = { preview: 0.4, main: 0.62 };

/** Each split's bounds (fractions): the CSS keeps the preview's least height on top of these. */
export const SPLIT_BOUNDS: Readonly<Record<keyof EditorSplits, readonly [number, number]>> = {
  preview: [0.15, 0.8],
  main: [0.4, 0.75],
};

const KEY = 'pulsus-dash.editor.splits';
let memory: EditorSplits = DEFAULT_SPLITS;

function clamp(which: keyof EditorSplits, v: number): number {
  const [lo, hi] = SPLIT_BOUNDS[which];
  return Math.min(hi, Math.max(lo, v));
}

/** The session's splits: storage first, else module memory; out-of-range values are clamped. */
export function readSplits(): EditorSplits {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (raw === null) return memory;
    const v = JSON.parse(raw) as Partial<Record<keyof EditorSplits, unknown>>;
    const num = (x: unknown, d: number): number =>
      typeof x === 'number' && Number.isFinite(x) ? x : d;
    return {
      preview: clamp('preview', num(v.preview, DEFAULT_SPLITS.preview)),
      main: clamp('main', num(v.main, DEFAULT_SPLITS.main)),
    };
  } catch {
    return memory;
  }
}

function writeSplits(s: EditorSplits): void {
  memory = s;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // Storage unavailable (private mode, quota): module memory keeps the split for the page.
  }
}

/** The session's splits as state; `set` clamps and stores. */
export function useEditorSplits(): [EditorSplits, (which: keyof EditorSplits, v: number) => void] {
  const [splits, setSplits] = useState(readSplits);
  const set = useCallback((which: keyof EditorSplits, v: number) => {
    setSplits((s) => {
      const next = { ...s, [which]: clamp(which, v) };
      writeSplits(next);
      return next;
    });
  }, []);
  return [splits, set];
}

/** The value after a splitter key, or null for another key. */
export function splitKey(
  key: string,
  shift: boolean,
  value: number,
  which: keyof EditorSplits,
): number | null {
  const step = shift ? 0.1 : 0.02;
  const [lo, hi] = SPLIT_BOUNDS[which];
  // The preview split moves down (its share grows) on ArrowDown; the column split right on ArrowRight.
  const grow = which === 'preview' ? 'ArrowDown' : 'ArrowRight';
  const shrink = which === 'preview' ? 'ArrowUp' : 'ArrowLeft';
  if (key === grow) return clamp(which, value + step);
  if (key === shrink) return clamp(which, value - step);
  if (key === 'Home') return lo;
  if (key === 'End') return hi;
  return null;
}

export function SplitHandle({
  which,
  label,
  value,
  container,
  onChange,
}: {
  which: keyof EditorSplits;
  label: string;
  value: number;
  /** The box the fraction is of: the left column (preview) or the workspace (columns). */
  container: () => HTMLElement | null;
  onChange: (which: keyof EditorSplits, v: number) => void;
}): JSX.Element {
  const drag = useRef<DOMRect | null>(null);
  const at = (e: PointerEvent<HTMLDivElement>, r: DOMRect): number =>
    which === 'preview'
      ? (e.clientY - r.top) / Math.max(1, r.height)
      : (e.clientX - r.left) / Math.max(1, r.width);
  const [lo, hi] = SPLIT_BOUNDS[which];
  return (
    // A focusable separator (APG window splitter): its keys move it.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      role="separator"
      aria-orientation={which === 'preview' ? 'horizontal' : 'vertical'}
      aria-label={label}
      aria-valuenow={Math.round(value * 100)}
      aria-valuemin={Math.round(lo * 100)}
      aria-valuemax={Math.round(hi * 100)}
      // A window splitter is focusable (APG): its keys move it.
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      className={cx(styles['editorSplit'])}
      data-editor-split={which}
      onPointerDown={(e) => {
        const box = container();
        if (box === null || e.button !== 0) return;
        e.preventDefault();
        drag.current = box.getBoundingClientRect();
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const r = drag.current;
        if (r !== null) onChange(which, at(e, r));
      }}
      onPointerUp={(e) => {
        drag.current = null;
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
        const v = splitKey(e.key, e.shiftKey, value, which);
        if (v === null) return;
        e.preventDefault();
        e.stopPropagation();
        onChange(which, v);
      }}
    />
  );
}
