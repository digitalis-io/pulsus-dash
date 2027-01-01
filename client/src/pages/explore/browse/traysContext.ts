/** How the cards beside each other know one another: the arrows go from one list to the next (T09 §4.9). */
import { createContext } from 'react';

export interface TraysControl {
  /** A list says how it is entered, at the row it was left at; false when it has none. Returns how it leaves. */
  readonly enter: (id: string, focus: () => boolean) => () => void;
  /** Goes to the list of the next card with rows; false when there is none on that side. */
  readonly cross: (from: string, by: 1 | -1) => boolean;
  /** Goes into the list of a card, or with null of the first that has rows. */
  readonly into: (id: string | null) => boolean;
  /** Goes to the search field of a card. */
  readonly search: (id: string) => void;
}

export const TraysContext = createContext<TraysControl>({
  enter: () => () => undefined,
  cross: () => false,
  into: () => false,
  search: () => undefined,
});

/** What is chosen in each card, by its id. */
export const SaidContext = createContext<ReadonlyMap<string, string | undefined>>(new Map());

/** What was pressed goes: once it has, and has left the focus to nobody, `go` takes it on. */
export function afterGone(go: () => void): void {
  requestAnimationFrame(() => {
    const at = document.activeElement;
    if (at === null || at === document.body) go();
  });
}

/** To the search of a list: into its field, which the button in the head opens. */
export function toSearch(root: HTMLElement | null, id: string): void {
  const head = root?.querySelector(`[data-tray="${id}"]`);
  const field = head?.querySelector<HTMLElement>('[data-tree-filter] input');
  if (field != null) field.focus();
  else head?.querySelector<HTMLElement>('[data-head-search]:not(:disabled)')?.click();
}
