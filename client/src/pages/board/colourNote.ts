/** Where a colour of its own doesn't show on a panel (#888 D4; T28-004), in words; null where it does. */
import type { DataPanelSpec } from '../../api/types';
import { tp } from '../../boards/t';

export function colourNote(vis: DataPanelSpec['vis']): string | null {
  if (vis.kind === 'line') {
    const by = vis.options?.colourBy;
    return by === 'value' || by === 'thresholds' ? tp('colour.byValue') : null;
  }
  // Without the state's colour, a stat's figures are in the text's.
  if (vis.kind === 'stat' && vis.options?.colourMode === 'none') return tp('colour.trendOnly');
  // With thresholds in force every value has a state, a healthy one too.
  return vis.thresholds === undefined ? null : tp('colour.byThresholds');
}
