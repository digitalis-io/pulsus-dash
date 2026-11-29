/** Stub (tests first): the Canvas 2D histogram (#208 Part 2, ADR-0043). */
import type { HistogramSpec } from '../api';
import type { LayerInput, LayerModel } from './draw';
import { layoutPlot } from './layout';
import { frameSummary, NONE } from './summary';

export function drawHistogram(i: LayerInput, _spec: HistogramSpec): LayerModel {
  const plot = layoutPlot('histogram', i.cssW, i.cssH, 0);
  return {
    summary: frameSummary('histogram', i.window, plot, 0, 0, NONE, null),
    pick: null,
    labelW: 0,
    valueDomain: null,
    bandHeld: false,
  };
}
