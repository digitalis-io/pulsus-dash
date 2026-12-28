/**
 * Where a colour of its own doesn't show on a panel (#888 D4; T28-004), in words; null where it does. `set`: what
 * the override of the colour sets, whose unit can take its bars from the panel's thresholds (T28-003).
 */
import type { DataPanelSpec, FieldProps } from '../../api/types';
import { apartFrom } from '../../boards/fieldsEditor';
import { tp } from '../../boards/t';

export function colourNote(vis: DataPanelSpec['vis'], set: FieldProps = {}): string | null {
  const o = vis.options;
  if (vis.kind === 'line')
    return o?.colourBy === 'value' || o?.colourBy === 'thresholds' ? tp('colour.byValue') : null;
  // Without the state's colour, a stat's figures are in the text's.
  if (vis.kind === 'stat' && o?.colourMode === 'none')
    return tp(
      o.graphMode === 'none' || o.queryType === 'instant' ? 'colour.nowhere' : 'colour.trendOnly',
    );
  // With thresholds in force every value has a state, a healthy one too.
  if (vis.thresholds === undefined || apartFrom(vis, set, false).includes('thresholds'))
    return null;
  return tp('colour.byThresholds');
}
