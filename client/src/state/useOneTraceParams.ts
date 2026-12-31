/**
 * The keys of the page of one trace as React state. `set` keeps the time and all other keys, and starts from the address as the
 * router has it now: a view that comes to rest just as a step is opened mustn't take the step away again.
 */
import { useCallback, useContext, useMemo } from 'react';
import {
  UNSAFE_DataRouterContext as DataRouterContext,
  useLocation,
  useNavigate,
} from 'react-router';
import { contextSearchString, readContextSearch } from './contextSearch';
import { readOne, writeOne, type OneAsks } from './oneTraceParams';
import { useTimeContext } from './useTimeContext';

export function useOneTraceParams(): {
  readonly asks: OneAsks;
  readonly set: (p: Partial<OneAsks>, o: { readonly replace: boolean }) => void;
} {
  const { rest, anchorMs, timeZone } = useTimeContext();
  const navigate = useNavigate();
  const router = useContext(DataRouterContext)?.router;
  const { pathname, search } = useLocation();
  const asks = useMemo(() => readOne(rest), [rest]);
  const set = useCallback(
    (p: Partial<OneAsks>, o: { readonly replace: boolean }) => {
      const now = router?.state.navigation.location ?? router?.state.location;
      // On the way to another page nothing is told any more.
      if (now !== undefined && now.pathname !== pathname) return;
      const env = { nowMs: anchorMs, timeZone };
      const c = readContextSearch(new URLSearchParams(now?.search ?? search), env);
      const next = contextSearchString(c.search, writeOne(c.rest, { ...readOne(c.rest), ...p }));
      void navigate(pathname + next, { replace: o.replace });
    },
    [router, search, anchorMs, timeZone, navigate, pathname],
  );
  return useMemo(() => ({ asks, set }), [asks, set]);
}
