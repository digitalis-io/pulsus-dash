/**
 * The backtest's fetch (#578 §4.1; T16 §4.5): the window cut into chunks of at most 10 000 ticks
 * of the rule's grid, at most 3 in flight, joined by series key; the context (routing groups and
 * incident history) of the joined series; and the simulation and figures per rule change.
 */
import type { Api } from '../api/Api';
import type { BacktestChunk, BacktestContext, PreviewDraft } from '../api/types';
import type { BacktestData } from './core/simulate';

/** The most ticks a backtest window has. */
export const MAX_TICKS = 50_000;
/** The most ticks of one chunk. */
export const CHUNK_TICKS = 10_000;
/** The most series a backtest keeps. */
export const MAX_SERIES = 500;
/** The most chunk requests in flight. */
export const MAX_IN_FLIGHT = 3;

export interface BacktestWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

/** A chunk's time range, both ends inclusive. */
export interface Chunk {
  readonly fromMs: number;
  readonly toMs: number;
}

/** The window's tick count bound: ceil((to − from + 1) / interval). */
export function tickCount(w: BacktestWindow, intervalMs: number): number {
  return Math.ceil((w.toMs - w.fromMs + 1) / intervalMs);
}

export function chunksOf(_w: BacktestWindow, _intervalMs: number): Chunk[] {
  return [];
}

export function joinChunks(
  _answers: readonly (BacktestChunk | undefined)[],
  _intervalMs: number,
  _cap: number = MAX_SERIES,
): BacktestData | 'noData' {
  return 'noData';
}

/** What a backtest fetches. */
export interface BacktestQuery {
  readonly draft: PreviewDraft;
  readonly ownerTeam: string;
  readonly ruleUid: string | null;
  readonly window: BacktestWindow;
  readonly intervalMs: number;
  readonly pastMs?: number;
}

export function fetchBacktest(
  _api: Api,
  _q: BacktestQuery,
  _signal?: AbortSignal,
): Promise<BacktestData | 'noData'> {
  return Promise.resolve('noData');
}

/** The context request's series: every joined series' labels in order, then `{}`. */
export function contextSeries(_d: BacktestData): Readonly<Record<string, string>>[] {
  return [];
}

/** What the context depends on. */
export interface ContextInputs {
  readonly binding: string;
  readonly ownerTeam: string;
  readonly ruleUid: string | null;
  readonly window: BacktestWindow;
  readonly title: string;
  readonly severity: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly series: readonly Readonly<Record<string, string>>[];
}

export interface BacktestContextRun {
  readonly data: BacktestContext | null;
  readonly error: unknown;
}

export function useBacktestContext(_i: ContextInputs | null): BacktestContextRun {
  return { data: null, error: null };
}
