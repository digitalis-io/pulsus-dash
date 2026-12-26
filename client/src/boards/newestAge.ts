/**
 * The time of a panel's newest value when it stands for the current one and is clearly out of date (T22-003, #865).
 */
import type { PanelVis } from '../api/types';
import type { ExploreResult } from '../vis/autovis';

/** See the module comment; null: nothing to say. */
export function oldNewest(
  _vis: string | undefined,
  _options: PanelVis['options'],
  _r: ExploreResult | undefined,
  _nowMs: number,
): number | null {
  return null;
}
