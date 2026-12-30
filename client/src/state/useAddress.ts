/**
 * The page's search string as the router has it now, a navigation on its way included (#888; SRF-017). `useLocation` has it
 * only when the page has rendered, which the router does in a transition: on a heavy board that is later than the
 * next key. On the way to another page it is this one's.
 */
import { useCallback, useContext, useSyncExternalStore } from 'react';
import { UNSAFE_DataRouterContext as DataRouterContext, useLocation } from 'react-router';

export function useAddress(): string {
  const { pathname, search } = useLocation();
  const router = useContext(DataRouterContext)?.router;
  const subscribe = useCallback(
    (tell: () => void) => router?.subscribe(tell) ?? (() => undefined),
    [router],
  );
  return useSyncExternalStore(subscribe, () => {
    const now = router?.state.navigation.location ?? router?.state.location;
    return now?.pathname === pathname ? now.search : search;
  });
}
