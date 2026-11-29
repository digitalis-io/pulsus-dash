/** Stub (tests first, #170). */
import type { SeriesFrame } from '../data/frames';
import type { HoverItem } from '../engine/api';
import type { InspectorTarget } from '../inspector/types';
import type { SeriesNames } from '../vis/legendFormat';

export function stateTarget(
  _series: readonly SeriesFrame[],
  _item: Extract<HoverItem, { kind: 'segment' }>,
  _panelId: string,
  _names: SeriesNames | null,
): InspectorTarget {
  return { type: 'value', key: null, labels: {}, name: '', value: NaN, tMs: null, state: null };
}
