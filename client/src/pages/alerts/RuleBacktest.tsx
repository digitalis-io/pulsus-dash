/**
 * The rule editor's backtest row (#627 §4.1; ALR-011, ALR-099, ALR-100, VIZ-059): the rule's
 * backtest (`useRuleBacktest`, shared with the panel's alert drawer) drawn as a line chart of the
 * rule's series over 30, 7 or 1 days, with the alert line and its handle, the Would fire lane (and,
 * for a linked rule, the Fired lane) and the four figures. A handle's commit writes the Condition's
 * value; nothing is read again until a query runs or the window changes. A managed rule's chart is
 * read-only (its line without a handle, T11-019). A saved condition the backtest cannot simulate
 * says so; the editor shows the preview below it.
 */
import { useId, type JSX } from 'react';
import { rulePanel } from '../../alerts/rulePanel';
import { severityHealth } from '../../alerts/states';
import { ta } from '../../alerts/t';
import type { RuleBacktest as Backtest } from '../../alerts/useRuleBacktest';
import { cx } from '../../kit/cx';
import { BacktestChart } from '../board/BacktestChart';
import { BacktestFigures } from '../board/BacktestFigures';
import styles from './Alerts.module.css';

export interface RuleBacktestProps {
  readonly bt: Backtest;
  /** The draft's title (the chart's). */
  readonly title: string;
  readonly severity: string;
  /** The handles draw no slider: the rule is managed, or a save is under way. */
  readonly readOnly: boolean;
}

export function RuleBacktest({ bt, title, severity, readOnly }: RuleBacktestProps): JSX.Element {
  const titleId = useId();
  return (
    <section
      className={cx(styles['card'], styles['backtestCard'])}
      aria-labelledby={titleId}
      data-rule-card=""
      data-rule-backtest=""
    >
      <div className={cx(styles['cardHeader'])}>
        <h2 id={titleId} className={cx(styles['cardTitle'])}>
          {ta('alerts.backtest.title')}
        </h2>
      </div>
      {bt.edits.length > 0 && (
        <BacktestFigures
          live={bt.live}
          id="draft"
          health={severityHealth(severity)}
          contextLoading={bt.run.status === 'contextLoading'}
        />
      )}
      {bt.unsupported ? (
        <p className={cx(styles['hint'])} role="status">
          {bt.notice}
        </p>
      ) : (
        <div className={cx(styles['backtestHost'])}>
          <BacktestChart
            panel={rulePanel(title)}
            resolved={null}
            live={bt.live}
            edits={bt.edits}
            {...(bt.fired === undefined ? {} : { fired: bt.fired })}
            window={bt.window}
            span={bt.span}
            onSpan={bt.setSpan}
            tooMany={bt.tooMany}
            notice={bt.notice}
            truncated={bt.run.data?.truncated ?? false}
            averaged={bt.run.averaged}
            progress={bt.progress}
            onRetry={bt.onRetry}
            readOnly={readOnly}
          />
        </div>
      )}
    </section>
  );
}
