/** The rule link query hash (T16-032). Stub. */
import type { QueryRef } from '../../boards/panelQueries';

export interface HashQuery {
  readonly ref: QueryRef;
  readonly lang: string;
  readonly text: string;
}

export function closure(_qs: readonly HashQuery[], _refs: readonly QueryRef[]): HashQuery[] {
  return [];
}

export function jcs(_qs: readonly HashQuery[]): string {
  return '';
}

export function queryHash(_qs: readonly HashQuery[], _refs: readonly QueryRef[]): string {
  return '';
}
