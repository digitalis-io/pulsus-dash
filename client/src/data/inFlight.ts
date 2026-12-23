import type { Query } from '@tanstack/react-query';

/**
 * A query with a request in flight, which an auto-refresh tick lets land. Not a panel whose value
 * shows and whose refused comparison waits to be asked for again (`PanelOutcome.comparing`
 * `'waiting'`, #828): the tick's own requests supersede that wait.
 */
export function inFlight(q: Query): boolean {
  if (q.state.fetchStatus !== 'fetching') return false;
  const data = q.state.data as { readonly comparing?: string } | null | undefined;
  return data?.comparing !== 'waiting';
}
