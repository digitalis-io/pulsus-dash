/**
 * Explore's alert coverage (#647 §4.1; ALR-040, T16-032, T16-035): not yet.
 */
import type { Tenant } from '../api/types';
import type { PanelRule } from './boardAlerts';

/** The refs Explore's query is hashed under. */
export const EXPLORE_REFS = ['A', 'B', 'C', 'D'] as const;

/** The query hashed under each of `EXPLORE_REFS`, in that order. */
export function exploreHashes(_lang: 'promql' | 'logql', _text: string): readonly string[] {
  return [];
}

/** The rules covering the shown query; none when the read failed. */
export interface ExploreAlerts {
  readonly rules: readonly PanelRule[];
  readonly failed: boolean;
  /** The tenant slug of the rule links. */
  readonly tenant: string;
}

/** The rules covering the shown query (`shown`) while it is the URL's (`current`). */
export function useExploreAlerts(
  tenant: Tenant,
  _lang: 'promql' | 'logql',
  _shown: string | null,
  _current: string,
  _line: boolean,
): ExploreAlerts {
  return { rules: [], failed: false, tenant: tenant.slug };
}

/** The note of a rule whose threshold compares another query than the matched one. */
export function exploreNote(_r: PanelRule): string | null {
  return null;
}
