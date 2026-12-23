import type { QueryClient } from '@tanstack/react-query';

/**
 * A mounted, enabled observer has the query of `key`: a panel in the viewport, a full screen or an
 * editor's preview, or Explore. Not the closure's own `enabled`: panels can share one query.
 */
export function isShown(qc: QueryClient, key: readonly unknown[]): boolean {
  return qc.getQueryCache().find({ queryKey: key, exact: true })?.isActive() === true;
}
