/** How much room the log page has: `useNarrow` for the fields beside the lines, `usePhone` for a row of tools. */
import { useSyncExternalStore } from 'react';

function mediaHook(query: string): () => boolean {
  const media = (): MediaQueryList | null =>
    typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia(query) : null;
  const subscribe = (l: () => void): (() => void) => {
    const m = media();
    m?.addEventListener('change', l);
    return () => {
      m?.removeEventListener('change', l);
    };
  };
  const matches = () => media()?.matches === true;
  return () => useSyncExternalStore(subscribe, matches);
}

/** The fields are a sheet from the bottom then. */
export const useNarrow = mediaHook('(width < 1000px)');
export const usePhone = mediaHook('(width < 700px)');
