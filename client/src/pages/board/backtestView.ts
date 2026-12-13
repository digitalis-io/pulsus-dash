/**
 * What the backtest chart draws (#673 §4.2a): the backtest's series in the panel's own kind and
 * style when the panel is a line or bars (an `auto` panel: its resolved kind), else as a line in
 * the panel's unit and colours, captioned "Backtest shown over time": a view without a value axis
 * over time (a stat, a gauge, a heatmap, a table…) cannot carry the alert line or the lane.
 */
import type { DataPanelSpec } from '../../api/types';
import type { Completeness } from '../../data/decode';
import type { FrameData, SeriesFrame } from '../../data/frames';
import type { VisKind, VisSpec } from '../../engine/api';
import { seriesFrameView } from '../../boards/panelRun';

const COMPLETE: Completeness = {
  truncated: false,
  warnings: [],
  infos: [],
  queryId: null,
  dataAgeMs: null,
  readCache: null,
  readCacheThroughMs: null,
};

/** The kind the backtest is drawn as, and whether it is the caption's line. */
export function backtestKind(
  panel: DataPanelSpec,
  resolved: VisKind | null,
): { readonly kind: 'line' | 'bars'; readonly overTime: boolean } {
  const k = panel.vis.kind === 'auto' ? (resolved ?? 'line') : panel.vis.kind;
  return k === 'line' || k === 'bars'
    ? { kind: k, overTime: false }
    : { kind: 'line', overTime: true };
}

/** The chart of the backtest's series; null when the panel's vis plans none. */
export function backtestFrame(
  panel: DataPanelSpec,
  resolved: VisKind | null,
  series: readonly SeriesFrame[],
  stepMs: number,
): { readonly spec: VisSpec; readonly data: FrameData; readonly overTime: boolean } | null {
  const { kind, overTime } = backtestKind(panel, resolved);
  const vis = overTime ? { ...panel.vis, kind: 'line' as const } : panel.vis;
  const v = seriesFrameView(
    kind,
    { kind: 'series', source: 'range', series, stepMs, completeness: COMPLETE },
    vis,
    panel.title,
  );
  return v.kind === 'frame' ? { spec: v.spec, data: v.data, overTime } : null;
}
