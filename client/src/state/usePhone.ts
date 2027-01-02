/**
 * Whether the window is as narrow as a breakpoint of the style sheets, for what a style sheet cannot do (#883).
 */
import { useSyncExternalStore } from 'react';

/** Whether `media` matches: known at the first render, and follows the window in the frame in which it changes. */
function mediaHook(media: string): () => boolean {
  /** The page's media query; null without `matchMedia`. */
  const query = (): MediaQueryList | null =>
    typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia(media) : null;
  const matches = (): boolean => query()?.matches ?? false;
  const subscribe = (changed: () => void): (() => void) => {
    const list = query();
    list?.addEventListener('change', changed);
    return () => list?.removeEventListener('change', changed);
  };
  return () => useSyncExternalStore(subscribe, matches);
}

/** A phone's: the breakpoint of the shell. */
export const usePhone = mediaHook('(width < 480px)');
/** Too narrow for a table with several numbers: the breakpoint of the query pages. */
export const useNarrow = mediaHook('(width < 700px)');
