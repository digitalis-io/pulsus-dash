/** What Admin › Users shows (#60 §8), `view` in the address: absent for the people. Another view is a step in the history. */
import { useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { contextSearchString, type SearchParamPair } from './contextSearch';
import { useTimeContext } from './useTimeContext';

export const USERS_VIEWS = ['people', 'accounts', 'tokens'] as const;
export type UsersView = (typeof USERS_VIEWS)[number];

export function useUsersView(): readonly [UsersView, (v: UsersView) => void] {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const given = rest.find(([k]) => k === 'view')?.[1];
  const set = useCallback(
    (v: UsersView) => {
      const others = rest.filter(([k]) => k !== 'view');
      const pairs: SearchParamPair[] = v === 'people' ? others : [...others, ['view', v]];
      pairs.sort((a, b) => (a[0] < b[0] ? -1 : 1));
      void navigate(pathname + contextSearchString(search, pairs));
    },
    [search, rest, navigate, pathname],
  );
  return [USERS_VIEWS.find((v) => v === given) ?? 'people', set];
}
