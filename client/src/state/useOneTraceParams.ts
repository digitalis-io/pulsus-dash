/** The keys of the page of one trace as React state. `set` keeps the time and all other keys. */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { contextSearchString } from './contextSearch';
import { readOne, writeOne, type OneAsks } from './oneTraceParams';
import { useTimeContext } from './useTimeContext';

export function useOneTraceParams(): {
  readonly asks: OneAsks;
  readonly set: (p: Partial<OneAsks>, o: { readonly replace: boolean }) => void;
} {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const asks = useMemo(() => readOne(rest), [rest]);
  const set = useCallback(
    (p: Partial<OneAsks>, o: { readonly replace: boolean }) => {
      const next = contextSearchString(search, writeOne(rest, { ...asks, ...p }));
      void navigate(pathname + next, { replace: o.replace });
    },
    [search, rest, asks, navigate, pathname],
  );
  return useMemo(() => ({ asks, set }), [asks, set]);
}
