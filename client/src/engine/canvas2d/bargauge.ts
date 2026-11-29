/**
 * The Canvas 2D bar gauge (ADR-0047; T22-028 to T22-030). Stub (tests first).
 */
import type { BargaugeSpec, CategoryRow, Coverage } from '../api';
import type { LayerInput, LayerModel } from './draw';
import { layoutPlot } from './layout';
import { frameSummary } from './summary';

export function drawBargauge(
  i: LayerInput,
  spec: BargaugeSpec,
  rows: readonly CategoryRow[],
  coverage: Coverage,
): LayerModel {
  void spec;
  void rows;
  void coverage;
  const plot = layoutPlot('bargauge', i.cssW, i.cssH, 0);
  return {
    summary: frameSummary(
      'bargauge',
      i.window,
      plot,
      0,
      0,
      { min: null, max: null, last: null },
      null,
    ),
    pick: null,
    labelW: 0,
    valueDomain: null,
    bandHeld: false,
  };
}
