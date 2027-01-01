/** The width of the lists at the left of the query pages, the same on all three. */
import { createContext } from 'react';
import { clampWidth } from '../../../kit/widths';

export const LISTS_KEY = 'pulsus-dash.queryWidth';
export const LISTS_USUAL = 336;

/** What the first list's head shows: the button that makes the names whole. */
export interface NamesSwitch {
  readonly isWhole: boolean;
  readonly flip: () => void;
  /** The list whose head has the button: the one that asked first. */
  readonly owner: string | null;
  readonly claim: (id: string) => void;
  readonly release: (id: string) => void;
}
export const NamesSwitchContext = createContext<NamesSwitch | null>(null);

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
