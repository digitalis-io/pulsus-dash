/**
 * How a board draws a LogQL panel of a kind (plan #67 §3.2). A module of its own, without the pager and the API: the
 * dashboard importer asks the same rule, also outside a browser (#888).
 */
import type { DataVisKind } from '../api/types';

export type LogPanelPath = 'stream' | 'logs-bars' | 'logs-frame';

/**
 * auto, logs → stream; bars → logs-bars; line, heatmap, stat, barchart, pie, geomap, stateTimeline,
 * table, bargauge, histogram, gauge, bullet → logs-frame (the pending kinds send nothing, plan #173
 * Part 1, #234 Part 1, #414, #430).
 */
export function logPanelPath(kind: DataVisKind): LogPanelPath {
  switch (kind) {
    case 'auto':
    case 'logs':
      return 'stream';
    case 'bars':
      return 'logs-bars';
    case 'line':
    case 'heatmap':
    case 'stat':
    case 'barchart':
    case 'pie':
    case 'geomap':
    case 'stateTimeline':
    case 'table':
    case 'bargauge':
    case 'histogram':
    case 'gauge':
    case 'bullet':
      return 'logs-frame';
  }
}
