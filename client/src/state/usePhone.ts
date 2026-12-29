/**
 * Whether the window is a phone's: the breakpoint of the shell's style sheets, for what a style sheet
 * cannot do (#883).
 */
import { useSyncExternalStore } from 'react';

const PHONE = '(width < 480px)';

/** The page's media query; null without `matchMedia`. */
const query = (): MediaQueryList | null =>
  typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia(PHONE) : null;

const matches = (): boolean => query()?.matches ?? false;

function subscribe(changed: () => void): () => void {
  const list = query();
  list?.addEventListener('change', changed);
  return () => list?.removeEventListener('change', changed);
}

/** Known at the first render, and follows the window in the frame in which it changes. */
export const usePhone = (): boolean => useSyncExternalStore(subscribe, matches);
