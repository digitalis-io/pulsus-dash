/**
 * The drawer's backtest figures (#673 §4.3; ALR-011, T16 §4.5 step 3): four cells on `surface-2`
 * in tabular numerals: "Would have fired · 12" (in the health colour), "Matched incidents · 2/2",
 * "Pages / month · 3.4", "Median lead · 4m". A figure not known says "—": matched and lead
 * without an incident history (with why), pages while the routing is unknown (busy while the
 * context loads). Figures computed for another value than the handle's show as updating (§4.1a).
 */
import { useCallback, useSyncExternalStore, type JSX } from 'react';
import type { Figures } from '../../alerts/core/figures';
import { leadText } from '../../alerts/backtest';
import { ta } from '../../alerts/t';
import { cx } from '../../kit/cx';
import { StateEncoding } from '../../theme/stateEncoding';
import type { ThresholdState } from '../../engine/api';
import styles from './Backtest.module.css';
import type { LiveSim } from './backtestLive';

export interface BacktestFiguresProps {
  readonly live: LiveSim | null;
  /** The rule id the figures are of. */
  readonly id: string;
  readonly health: ThresholdState;
  /** The context (routing, incidents) is loading: pages are busy. */
  readonly contextLoading: boolean;
}

const NONE = (): (() => void) => () => undefined;

export function BacktestFigures(p: BacktestFiguresProps): JSX.Element {
  const { live } = p;
  const subscribe = useCallback(
    (cb: () => void) => (live === null ? NONE() : live.subscribe(cb)),
    [live],
  );
  const get = useCallback(() => (live === null ? null : live.snapshot()), [live]);
  const snap = useSyncExternalStore(subscribe, get, get);
  return (
    <FigureCells
      figures={snap?.result?.figures.get(p.id) ?? null}
      current={snap?.current.get(p.id) === true}
      health={p.health}
      contextLoading={p.contextLoading}
    />
  );
}

/** The four figures of `figures` (null: not yet), current or updating. */
export function FigureCells(p: {
  readonly figures: Figures | null;
  readonly current: boolean;
  readonly health: ThresholdState;
  readonly contextLoading: boolean;
}): JSX.Element {
  const { figures: f, current } = p;
  const dash = ta('alerts.backtest.none');
  const matched =
    f === null || f.matched === null || f.incidents === null
      ? dash
      : `${String(f.matched)}/${String(f.incidents)}`;
  const pages = f === null || f.pagesPerMonth === null ? dash : String(f.pagesPerMonth);
  const lead = f === null || f.medianLeadMs === null ? dash : leadText(f.medianLeadMs);
  return (
    <ul
      className={cx(styles['figures'], !current && styles['updating'])}
      aria-label={ta('alerts.backtest.figures')}
      data-backtest-figures=""
      data-fresh={current ? 'current' : 'updating'}
      aria-busy={!current}
    >
      <li
        className={cx(styles['figure'], styles['fired'], StateEncoding[p.health].className)}
        aria-busy={!current}
      >
        {ta('alerts.backtest.fired', { n: f === null ? dash : f.fired })}
      </li>
      <li className={cx(styles['figure'])} aria-busy={!current}>
        {ta('alerts.backtest.matched', { n: matched })}
      </li>
      <li className={cx(styles['figure'])} aria-busy={!current || p.contextLoading}>
        {ta('alerts.backtest.pages', { n: pages })}
      </li>
      <li className={cx(styles['figure'])} aria-busy={!current}>
        {ta('alerts.backtest.lead', { n: lead })}
      </li>
      {f !== null && f.matched === null && !p.contextLoading && (
        <li className={cx(styles['figureNote'])}>{ta('alerts.backtest.historyOff')}</li>
      )}
    </ul>
  );
}
