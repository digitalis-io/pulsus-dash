/** When the lists of a query page read: in a tab that somebody sees, and once the keys rest. */
import { useEffect, useState, useSyncExternalStore } from 'react';

const subscribeVisible = (l: () => void) => {
  document.addEventListener('visibilitychange', l);
  return () => {
    document.removeEventListener('visibilitychange', l);
  };
};
/** A tab that nobody sees reads nothing. */
export const useVisible = (): boolean =>
  useSyncExternalStore(subscribeVisible, () => document.visibilityState !== 'hidden');

/** How long the keys rest before anything is read. */
export const REST_MS = 300;

/** `value` once it has rested, or at once with `now`: a press isn't typing. */
export function useRested(value: string, now: boolean): string {
  const [rested, setRested] = useState(value);
  if (now && rested !== value) setRested(value);
  useEffect(() => {
    if (rested === value) return undefined;
    const t = setTimeout(() => {
      setRested(value);
    }, REST_MS);
    return () => {
      clearTimeout(t);
    };
  }, [value, rested]);
  return now ? value : rested;
}
