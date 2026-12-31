/**
 * What came of the last press on a silence: one message over the page, with one thing to do about it. It outlives the form or
 * dialog that it is about; the mark in the header shows it (`SilenceMark`).
 */
import { useSyncExternalStore } from 'react';

export interface Said {
  readonly text: string;
  readonly act?: { readonly label: string; readonly run: () => void };
}

let current: Said | null = null;
const watchers = new Set<() => void>();
const subscribe = (w: () => void): (() => void) => {
  watchers.add(w);
  return () => {
    watchers.delete(w);
  };
};

export function say(s: Said | null): void {
  current = s;
  for (const w of watchers) w();
}

export const useSaid = (): Said | null => useSyncExternalStore(subscribe, () => current);
