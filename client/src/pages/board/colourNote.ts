/**
 * Where a colour of its own doesn't show on a panel (#888 D4; T28-004), in words; null where it does. `judged`: whether
 * thresholds judge the values it is of, the panel's or, for a card, those in force for its fields (T28-003).
 */
import type { DataPanelSpec } from '../../api/types';
import { tp } from '../../boards/t';
import { mapsStates } from '../../vis/mappedLooks';
import { hasThresholds } from '../../vis/thresholds';

export function colourNote(vis: DataPanelSpec['vis'], judged = hasThresholds(vis)): string | null {
  const o = vis.options;
  if (vis.kind === 'line')
    return o?.colourBy === 'value' || o?.colourBy === 'thresholds' ? tp('colour.byValue') : null;
  // Without the state's colour, a stat's figures are in the text's.
  if (vis.kind === 'stat' && o?.colourMode === 'none')
    return tp(
      o.graphMode === 'none' || o.queryType === 'instant' ? 'colour.nowhere' : 'colour.trendOnly',
    );
  // With thresholds every value has a state, a healthy one too, or is one that they can't judge (T22-032).
  if (judged) return tp('colour.byThresholds');
  return mapsStates(vis) ? tp('colour.byMappings') : null;
}
