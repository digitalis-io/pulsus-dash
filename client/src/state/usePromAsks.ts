/** What the PromQL page asks for (`promParams.ts`) as React state: `set` puts it into the address, with all else in it kept. */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { contextSearchString } from './contextSearch';
import { readPromAsks, writePromAsks, type PromAsks } from './promParams';
import { useTimeContext } from './useTimeContext';

export function usePromAsks(): {
  readonly asks: PromAsks;
  readonly set: (a: PromAsks, o: { readonly replace: boolean }) => void;
} {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const asks = useMemo(() => readPromAsks(rest), [rest]);
  const set = useCallback(
    (a: PromAsks, o: { readonly replace: boolean }) => {
      void navigate(pathname + contextSearchString(search, writePromAsks(rest, a)), {
        replace: o.replace,
      });
    },
    [search, rest, navigate, pathname],
  );
  return useMemo(() => ({ asks, set }), [asks, set]);
}
