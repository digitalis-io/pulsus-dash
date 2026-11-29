/**
 * Explore's label filters as React state (#193, T25-010): the board's `f=` pairs, read with the
 * board's own reader (`readBoardParams`), so a pivot's filters are what Explore applies. `remove`
 * navigates to the canonical search without one (a push: Back restores it).
 */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { readBoardParams, withFilter, type BoardFilter } from './boardParams';
import { contextSearchString } from './contextSearch';
import { useTimeContext } from './useTimeContext';

export interface ExploreFilters {
  /** URL order; [] with none. */
  readonly filters: readonly BoardFilter[];
  /** JSON of the `[key, value]` pairs: a stable key for the runs. */
  readonly key: string;
  readonly remove: (key: string) => void;
}

export function useExploreFilters(): ExploreFilters {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const key = useMemo(
    () => JSON.stringify(readBoardParams(rest).filters.map((f) => [f.key, f.value])),
    [rest],
  );
  // One array per distinct list: a URL change elsewhere keeps the runs' inputs equal.
  const filters = useMemo(
    () => (JSON.parse(key) as [string, string][]).map(([k, value]) => ({ key: k, value })),
    [key],
  );
  const remove = useCallback(
    (k: string) => {
      void navigate(pathname + contextSearchString(search, withFilter(rest, k, null)));
    },
    [navigate, pathname, search, rest],
  );
  return useMemo(() => ({ filters, key, remove }), [filters, key, remove]);
}
