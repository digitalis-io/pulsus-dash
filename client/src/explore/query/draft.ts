/** The text in the query field, as it is typed. It is outside React's state, so a key re-renders only what shows it. */
import { useDeferredValue, useSyncExternalStore } from 'react';

export class Draft {
  #text: string;
  readonly #listeners = new Set<() => void>();

  constructor(text: string) {
    this.#text = text;
  }

  get = (): string => this.#text;

  set(text: string): void {
    if (text === this.#text) return;
    this.#text = text;
    for (const l of [...this.#listeners]) l();
  }

  subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l);
    return () => {
      this.#listeners.delete(l);
    };
  };
}

/** What `of` says about the text; renders only when that changes. */
export function useDraft<T extends string | number | boolean>(
  d: Draft,
  of: (text: string) => T,
): T {
  return useSyncExternalStore(d.subscribe, () => of(d.get()));
}

const same = (text: string) => text;

/** The text, a moment behind the keys when there is much to do. */
export const useDraftText = (d: Draft): string => useDeferredValue(useDraft(d, same));
