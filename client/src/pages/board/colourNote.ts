/**
 * Where a colour of its own doesn't show on a panel (#888 D4; T28-004), in words; null where it does. `apart`: the
 * unit of the colour's override takes its bars from the panel's thresholds (`apartFrom`, T28-003).
 */
import type { DataPanelSpec } from '../../api/types';
import { tp } from '../../boards/t';
import { hasStates } from '../../vis/mappedLooks';

export function colourNote(vis: DataPanelSpec['vis'], apart = false): string | null {
  const o = vis.options;
  if (vis.kind === 'line')
    return o?.colourBy === 'value' || o?.colourBy === 'thresholds' ? tp('colour.byValue') : null;
  // Without the state's colour, a stat's figures are in the text's.
  if (vis.kind === 'stat' && o?.colourMode === 'none')
    return tp(
      o.graphMode === 'none' || o.queryType === 'instant' ? 'colour.nowhere' : 'colour.trendOnly',
    );
  // With thresholds in force every value has a state, a healthy one too.
  if (vis.thresholds === undefined || apart)
    return hasStates({ ...vis, thresholds: undefined }) ? tp('colour.byMappings') : null;
  return tp('colour.byThresholds');
}
