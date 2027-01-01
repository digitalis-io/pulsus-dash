/** A list whose rows are one stop for Tab: the arrows, Home and End go from one to the next. */
import type { KeyboardEvent } from 'react';

const ROW = '[data-row]';

/** Of the element around the rows. Its rows have `data-row`, the first of them or the one it was left at `tabIndex` 0. */
export function goRows(e: KeyboardEvent<HTMLElement>): void {
  if (e.metaKey || e.ctrlKey || e.altKey || !(e.target instanceof HTMLElement)) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(ROW)];
  const at = rows.indexOf(e.target);
  if (at < 0) return;
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key];
  if (to === undefined) return;
  e.preventDefault();
  const row = rows[Math.max(0, Math.min(rows.length - 1, to))];
  row?.focus();
  row?.scrollIntoView({ block: 'nearest' });
}
