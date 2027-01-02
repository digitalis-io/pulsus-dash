/** The width of the lists at the left of the query pages, the same on all three. */
import { useSyncExternalStore } from 'react';
import {
  clampWidth,
  readWidth,
  switchedWidth,
  writeWidth,
  type WidthState,
} from '../../../kit/widths';
import { safeStorage } from '../../../theme/theme';

export const LISTS_KEY = 'pulsus-dash.queryWidth';
export const LISTS_USUAL = 336;

let now: WidthState | null = null;
const told = new Set<() => void>();

const current = (): WidthState => (now ??= readWidth(safeStorage(), LISTS_KEY, LISTS_USUAL));

/** `isKept`: also for the next visit; while the edge is dragged it isn't. */
export function setListsWidth(next: WidthState, isKept = true): void {
  now = next;
  if (isKept) writeWidth(safeStorage(), LISTS_KEY, next);
  for (const tell of told) tell();
}

/** The width that the edge was dragged to stays. */
export const keepListsWidth = (): void => {
  setListsWidth(current());
};

/** As it was kept last: a drag was given up, or the page is opened anew. */
export function forgetListsWidth(): void {
  now = null;
  for (const tell of told) tell();
}

const subscribe = (tell: () => void): (() => void) => {
  told.add(tell);
  return () => {
    told.delete(tell);
  };
};

/** One for the column and the button in its first head, which a page may draw apart from each other. */
export const useListsWidth = (): WidthState => useSyncExternalStore(subscribe, current);

/** Whole names, or the person's own width again. `inside`: something in the column. */
export function switchNames(inside: Element | null): void {
  const lists = inside?.closest('aside') ?? null;
  if (lists !== null) setListsWidth(switchedWidth(current(), widthOfLists(lists), LISTS_USUAL));
}

/** The width at which no name that is in sight now is cut. A name in two parts is cut by what both lack. */
export function widthOfLists(lists: HTMLElement): number {
  const lacks = new Map<Element, number>();
  for (const el of lists.querySelectorAll<HTMLElement>('span, a, button')) {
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
