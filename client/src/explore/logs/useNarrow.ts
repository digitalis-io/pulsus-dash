/** Whether the page has no room for the fields beside the lines: they are a sheet from the bottom then. */
import { useSyncExternalStore } from 'react';

const QUERY = '(width < 1000px)';
const media = (): MediaQueryList | null =>
  typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia(QUERY) : null;

function subscribe(l: () => void): () => void {
  const m = media();
  m?.addEventListener('change', l);
  return () => {
    m?.removeEventListener('change', l);
  };
}

export const useNarrow = (): boolean =>
  useSyncExternalStore(subscribe, () => media()?.matches === true);
