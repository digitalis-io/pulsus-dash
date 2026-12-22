/**
 * The contact point list's one key, `q` (#763 §4.1): a search of at most 100 code points, absent
 * when empty. Writing it replaces the history entry and keeps the time Context.
 */
import { useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { contextSearchString, type SearchParamPair } from './contextSearch';
import { useTimeContext } from './useTimeContext';

const cut = (q: string): string => Array.from(q).slice(0, 100).join('');

export function readContactSearch(rest: readonly SearchParamPair[]): string {
  return cut(rest.find(([k]) => k === 'q')?.[1] ?? '');
}

export function useContactSearch(): readonly [string, (q: string) => void] {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const set = useCallback(
    (q: string) => {
      const others = rest.filter(([k]) => k !== 'q');
      const next = cut(q.trim());
      const pairs: SearchParamPair[] = next === '' ? others : [...others, ['q', next]];
      pairs.sort((a, b) => (a[0] < b[0] ? -1 : 1));
      void navigate(pathname + contextSearchString(search, pairs), { replace: true });
    },
    [search, rest, navigate, pathname],
  );
  return [readContactSearch(rest), set];
}
