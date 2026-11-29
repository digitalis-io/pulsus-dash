/**
 * A panel's legend as its body draws it (#295; VIZ-057): the stored `vis.legend` with the defaults.
 * No legend is the table (board spec v2); a list legend (board spec v11, the legend-list version)
 * is at the bottom with the last value unless it stores otherwise.
 */
import type { DataPanelSpec } from '../api/types';

export type LegendPlacement = 'bottom' | 'right';
export type LegendValue = 'last' | 'none';

export type PanelLegend =
  | { readonly mode: 'table' }
  | { readonly mode: 'hidden' }
  | { readonly mode: 'list'; readonly placement: LegendPlacement; readonly value: LegendValue };

const TABLE: PanelLegend = Object.freeze({ mode: 'table' });
const HIDDEN: PanelLegend = Object.freeze({ mode: 'hidden' });

/** `vis.legend` with its defaults; the table and hidden results are shared, frozen objects. */
export function panelLegend(vis: DataPanelSpec['vis']): PanelLegend {
  const l = vis.legend;
  if (l === undefined || l.mode === 'table') return TABLE;
  if (l.mode === 'hidden') return HIDDEN;
  return { mode: 'list', placement: l.placement ?? 'bottom', value: l.value ?? 'last' };
}
