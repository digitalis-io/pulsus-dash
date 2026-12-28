/**
 * The order of a legend's rows while somebody uses it (#888, T22-019). A legend that is sorted by a value takes
 * another order with a refresh, and a row would go from under the pointer just before a press. So the rows keep their
 * places while the pointer is in the legend, or the keyboard's focus, and catch up when it leaves; their values are
 * always the new ones. Another sort counts at once.
 */
import { useEffect, useMemo, useState, type FocusEvent } from 'react';
import type { SeriesRow } from '../../explore/seriesRows';

export interface HoldOrder {
  readonly onPointerEnter: () => void;
  readonly onPointerLeave: () => void;
  readonly onFocus: (e: FocusEvent) => void;
  readonly onBlur: (e: FocusEvent) => void;
}

interface Kept {
  readonly sort: string;
  readonly keys: readonly string[];
}

/** `rows` in the order of `keys`; those it doesn't name follow in their own. */
function inOrder(rows: readonly SeriesRow[], keys: readonly string[]): readonly SeriesRow[] {
  const at = new Map(keys.map((k, i) => [k, i]));
  const place = (r: SeriesRow): number => at.get(r.key) ?? keys.length;
  return [...rows].sort((a, b) => place(a) - place(b));
}

/** Focus stays inside the legend, or inside the dialog that has its table. */
const staysIn = (e: FocusEvent): boolean => {
  const to = e.relatedTarget;
  return (
    to !== null &&
    (e.currentTarget.contains(to) || e.target.closest('[role="dialog"]')?.contains(to) === true)
  );
};

/** The rows to draw, sorted by `sort` or as they were, and the handlers of the legend's element. */
export function useHeldOrder(
  rows: readonly SeriesRow[],
  sort: string,
): readonly [readonly SeriesRow[], HoldOrder] {
  const [pointer, setPointer] = useState(false);
  // The keyboard's focus alone: a press leaves the focus behind when the pointer is long gone.
  const [focus, setFocus] = useState(false);
  const [kept, setKept] = useState<Kept | null>(null);
  const held = pointer || focus;
  if (held && kept?.sort !== sort) setKept({ sort, keys: rows.map((r) => r.key) });
  if (!held && kept !== null) setKept(null);
  // A focused row that is gone, or a popover that closed, sends no blur.
  useEffect(() => {
    if (!focus) return;
    const frame = requestAnimationFrame(() => {
      const at = document.activeElement;
      if (at === null || at === document.body) setFocus(false);
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [focus, rows]);
  const hold = useMemo<HoldOrder>(
    () => ({
      onPointerEnter: () => {
        setPointer(true);
      },
      onPointerLeave: () => {
        setPointer(false);
      },
      onFocus: (e) => {
        if (e.target.matches(':focus-visible')) setFocus(true);
      },
      onBlur: (e) => {
        if (!staysIn(e)) setFocus(false);
      },
    }),
    [],
  );
  const shown = useMemo(
    () => (held && kept?.sort === sort ? inOrder(rows, kept.keys) : rows),
    [held, kept, rows, sort],
  );
  return [shown, hold];
}
