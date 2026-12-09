/** The seed of an alert from a chart (#527 §3.3). Stub until the implementation lands. */
import type { QueryRef } from '../boards/panelQueries';
import type { InspectRequest, Labels } from '../inspector/types';

export interface AlertSeed {
  readonly series?: { readonly key: string; readonly labels: Labels; readonly ref: QueryRef };
  readonly entityId?: string;
  readonly window: { readonly fromMs: number; readonly toMs: number };
  readonly threshold: number | null;
}

export function seedFromInspect(
  req: InspectRequest,
  _values: (ref: QueryRef, key?: string) => number[],
  _refOf: (key: string) => QueryRef,
): AlertSeed {
  return { window: req.origin.window, threshold: null };
}
