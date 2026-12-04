/**
 * Whether the app is on its way off a page, read from the data router's live state at the moment
 * of decision (#528 review r8): `router.state` is read synchronously, never mirrored through an
 * effect, so a late mutation answer or a debounced URL write cannot override a navigation that
 * has already started. `App` provides the router instance.
 */
import { createContext, useCallback, useContext } from 'react';
import type { DataRouter } from 'react-router';

/** The app's data router; null outside `App` (component tests), where nothing is leaving. */
export const RouterInstanceContext = createContext<DataRouter | null>(null);

/**
 * True when the router has left `currentPath` (its location is elsewhere) or a navigation to
 * another path is under way.
 */
export function isLeaving(router: DataRouter | null, currentPath: string): boolean {
  if (router === null) return false;
  const { location, navigation } = router.state;
  if (location.pathname !== currentPath) return true;
  return navigation.state !== 'idle' && navigation.location.pathname !== currentPath;
}

/** `isLeaving` bound to the app's router: call it at the moment of decision. */
export function useIsLeaving(): (currentPath: string) => boolean {
  const router = useContext(RouterInstanceContext);
  return useCallback((currentPath: string) => isLeaving(router, currentPath), [router]);
}

/** The app's data router, or null outside `App`. */
export function useRouterInstance(): DataRouter | null {
  return useContext(RouterInstanceContext);
}

/**
 * Whether the router is still, and only, on the history entry `key` (review r9): its live location
 * has that key and no navigation is under way. Without a router (component tests) it is true.
 */
export function stillOn(router: DataRouter | null, key: string | null): boolean {
  if (router === null) return true;
  return router.state.location.key === key && router.state.navigation.state === 'idle';
}
