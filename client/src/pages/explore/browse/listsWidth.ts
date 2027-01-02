/** The width of the lists at the left of the query pages, the same on all three. */
import { useSyncExternalStore } from 'react';
import { clampWidth, readWidth, writeWidth, type WidthState } from '../../../kit/widths';
import { safeStorage } from '../../../theme/theme';

export const LISTS_KEY = 'pulsus-dash.queryWidth';
export const LISTS_USUAL = 336;

let now: WidthState | null = null;
/** The width before the edge was dragged, while it is. */
let before: WidthState | null = null;
const told = new Set<() => void>();

const current = (): WidthState => (now ??= readWidth(safeStorage(), LISTS_KEY, LISTS_USUAL));

const show = (next: WidthState): void => {
  now = next;
  for (const tell of told) tell();
};

export function setListsWidth(next: WidthState): void {
  before = null;
  writeWidth(safeStorage(), LISTS_KEY, next);
  show(next);
}

/** While the edge is dragged: not kept yet. */
export function dragListsWidth(next: WidthState): void {
  before ??= current();
  show(next);
}

/** The width that the edge was dragged to stays. */
export const keepListsWidth = (): void => {
  setListsWidth(current());
};

/** A drag was given up. */
export function undragListsWidth(): void {
  if (before !== null) show(before);
  before = null;
}

const subscribe = (tell: () => void): (() => void) => {
  told.add(tell);
  return () => {
    told.delete(tell);
  };
};

/** One for the column and the button in its first head, which a page may draw apart from each other. */
export const useListsWidth = (): WidthState => useSyncExternalStore(subscribe, current);

/** Whole names, or the person's own width again, which is kept meanwhile. `inside`: something in the column. */
export function switchNames(inside: Element | null): void {
  const lists = inside?.closest('aside') ?? null;
  const { own, fit } = current();
  if (lists !== null) setListsWidth({ own, fit: fit === null ? widthOfLists(lists) : null });
}

/** The width at which no name that is in sight now is cut. A name in two parts is cut by what both lack. */
export function widthOfLists(lists: HTMLElement): number {
  const lacks = new Map<Element, number>();
  for (const el of lists.querySelectorAll('*')) {
    const less = el.scrollWidth - el.clientWidth;
    if (less <= 0 || el.clientWidth === 0 || getComputedStyle(el).textOverflow !== 'ellipsis')
      continue;
    const name =
      el.hasAttribute('data-begin') || el.hasAttribute('data-end') ? el.parentElement : el;
    if (name !== null) lacks.set(name, (lacks.get(name) ?? 0) + less);
  }
  const most = Math.max(0, ...lacks.values());
  return clampWidth(lists.getBoundingClientRect().width + (most > 0 ? most + 2 : 0));
}
