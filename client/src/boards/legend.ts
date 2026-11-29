import type { DataPanelSpec } from '../api/types';

export type PanelLegend = { readonly mode: 'table' };

export function panelLegend(_vis: DataPanelSpec['vis']): PanelLegend {
  return { mode: 'table' };
}
