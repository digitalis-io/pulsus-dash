/** The backtest's figures (#578 §3.2, §4.4; ALR-011): firings, incidents, lead time, pages. */
import type { BacktestData, Simulation } from './simulate';

/** A past incident; `endMs` null while open. */
export interface BacktestIncident {
  readonly id: string;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly entities: readonly string[];
}

/** The organisation's incident history over the window. */
export type IncidentHistory =
  | { readonly available: false }
  | {
      readonly available: true;
      readonly truncated: boolean;
      readonly incidents: readonly BacktestIncident[];
    };

/** A notification group and its route's timings. */
export interface Group {
  readonly key: string;
  readonly waitMs: number;
  readonly intervalMs: number;
  readonly repeatMs: number;
}

export interface Figures {
  readonly fired: number;
  readonly markers: readonly { readonly series: number; readonly t: number }[];
  readonly spans: readonly {
    readonly series: number;
    readonly from: number;
    readonly to: number;
  }[];
  /** null only when the history is unavailable. */
  readonly matched: number | null;
  readonly incidents: number | null;
  readonly unmatchedFirings: number;
  readonly medianLeadMs: number | null;
  readonly pagesPerMonth: number;
}

export interface FiguresContext {
  readonly history: IncidentHistory;
  readonly groups: readonly Group[];
  /** Per series, then the placeholder's last: the group indexes. */
  readonly seriesGroups: readonly (readonly number[])[];
  readonly notify: boolean;
}

export function figures(_s: Simulation, _d: BacktestData, _ctx: FiguresContext): Figures {
  return {
    fired: 0,
    markers: [],
    spans: [],
    matched: null,
    incidents: null,
    unmatchedFirings: 0,
    medianLeadMs: null,
    pagesPerMonth: 0,
  };
}
