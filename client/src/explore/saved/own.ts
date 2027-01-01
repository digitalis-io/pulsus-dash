/**
 * What is known of one's own changes of saved queries (T09-022 rule 8). It outlives the page: one may leave before the answer and
 * come back, and the address still has the state from before. Nothing of it is stored, so a reload forgets it.
 */
import type { QueryClient } from '@tanstack/react-query';
import { Changes } from './saving';
import { States } from './states';

export interface Own {
  readonly states: States;
  readonly changes: Changes;
}

/** Tenants and persons that are remembered, those used last. */
const MOST = 8;
const all = new WeakMap<QueryClient, Map<string, Own>>();

/** That of `person` in `tenant`, for as long as the app is open. */
export function ownOf(client: QueryClient, tenant: string, person: string): Own {
  const known = all.get(client) ?? new Map<string, Own>();
  all.set(client, known);
  const key = JSON.stringify([tenant, person]);
  const own = known.get(key) ?? { states: new States(), changes: new Changes() };
  known.delete(key);
  known.set(key, own);
  for (const oldest of known.keys()) {
    if (known.size <= MOST) break;
    known.delete(oldest);
  }
  return own;
}
