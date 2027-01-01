/** What the PromQL page asks for (`promParams.ts`) as React state: `set` puts it into the address, with all else in it kept. */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { contextSearchString } from './contextSearch';
import { readPromAsks, writePromAsks, type PromAsks } from './promParams';
import { readSaved, withSaved, type SavedParam } from './savedParam';
import { useTimeContext } from './useTimeContext';

export function usePromAsks(): {
  readonly asks: PromAsks;
  /** Which saved query the address says that is of. */
  readonly saved: SavedParam | null;
  readonly set: (a: PromAsks, saved: SavedParam | null, o: { readonly replace: boolean }) => void;
} {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const asks = useMemo(() => readPromAsks(rest), [rest]);
  const saved = useMemo(() => readSaved(rest), [rest]);
  const set = useCallback(
    (a: PromAsks, of: SavedParam | null, o: { readonly replace: boolean }) => {
      const next = withSaved(writePromAsks(rest, a), of);
      void navigate(pathname + contextSearchString(search, next), { replace: o.replace });
    },
    [search, rest, navigate, pathname],
  );
  return useMemo(() => ({ asks, saved, set }), [asks, saved, set]);
}
