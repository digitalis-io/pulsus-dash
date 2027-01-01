/**
 * The keys of a page of traces as React state. `set` keeps the time and all other keys, and starts from the address as the
 * router has it now: a view that comes to rest just as a step is opened mustn't take the step away again.
 */
import { useCallback, useContext, useMemo } from 'react';
import {
  UNSAFE_DataRouterContext as DataRouterContext,
  useLocation,
  useNavigate,
} from 'react-router';
import { contextSearchString, readContextSearch, type SearchParamPair } from './contextSearch';
import { readSaved, withSaved, type SavedParam } from './savedParam';
import { useTimeContext } from './useTimeContext';

type Pairs = readonly SearchParamPair[];

export interface TraceParams<T> {
  readonly asks: T;
  /** Which saved query the address says that is of. */
  readonly saved: SavedParam | null;
  /** `saved` absent: as it is. */
  readonly set: (
    p: Partial<T> & { readonly saved?: SavedParam | null },
    o: { readonly replace: boolean },
  ) => void;
}

/** `read` and `write` stay the same. */
export function useTraceParams<T>(
  read: (rest: Pairs) => T,
  write: (rest: Pairs, asks: T) => SearchParamPair[],
): TraceParams<T> {
  const { rest, anchorMs, timeZone } = useTimeContext();
  const navigate = useNavigate();
  const router = useContext(DataRouterContext)?.router;
  const { pathname, search } = useLocation();
  const asks = useMemo(() => read(rest), [read, rest]);
  const saved = useMemo(() => readSaved(rest), [rest]);
  const set = useCallback(
    (p: Partial<T> & { readonly saved?: SavedParam | null }, o: { readonly replace: boolean }) => {
      const now = router?.state.navigation.location ?? router?.state.location;
      // On the way to another page nothing is told any more.
      if (now !== undefined && now.pathname !== pathname) return;
      const env = { nowMs: anchorMs, timeZone };
      const c = readContextSearch(new URLSearchParams(now?.search ?? search), env);
      const next = write(c.rest, { ...read(c.rest), ...p });
      const named = p.saved === undefined ? next : withSaved(next, p.saved);
      void navigate(pathname + contextSearchString(c.search, named), { replace: o.replace });
    },
    [router, search, anchorMs, timeZone, navigate, pathname, read, write],
  );
  return useMemo(() => ({ asks, saved, set }), [asks, saved, set]);
}
