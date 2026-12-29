/**
 * The Preview card of the rule editor (#528 §3.6, §4.1, §4.2; ALR-099, T27-013): the condition
 * ref as the evaluator plans it, run over the window on the rule's own step grid by the preview
 * route, drawn as a line chart (`distinctPlan` + `ChartFrame`) with the condition's threshold lines
 * in the severity's state. The editor shows it only for a saved condition the backtest cannot
 * simulate (#627 §4.1), below the backtest's notice. The window presets set the page's time range;
 * one over 11 000 steps at the rule's step is disabled. A truncated answer has the boards'
 * "Partial data" badge, one with warnings "Warnings" (#829, PRF-031).
 */
import { useId, useMemo, type JSX } from 'react';
import { conditionChip, previewThresholds, severityState } from '../../alerts/condition';
import type { RuleDraft } from '../../alerts/draft';
import { errorMessage } from '../../alerts/fieldErrors';
import { fitsPreview } from '../../alerts/preview';
import { isApiError, type RulePreview as Preview } from '../../api/types';
import { ChartFrame } from '../../charts/ChartFrame';
import { ta } from '../../alerts/t';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { useTimeContext } from '../../state/useTimeContext';
import { StateEncoding } from '../../theme/stateEncoding';
import { distinctPlan } from '../../vis/distinctColours';
import { panelUnits } from '../../vis/units';
import { PanelNotices } from '../board/PanelNotices';
import styles from './Alerts.module.css';

const WINDOWS = [
  { id: '1h', ms: 3_600_000 },
  { id: '6h', ms: 21_600_000 },
  { id: '24h', ms: 86_400_000 },
  { id: '7d', ms: 604_800_000 },
] as const;
type WindowId = (typeof WINDOWS)[number]['id'];

const SECOND = 's';

/** A step as "1m 30s", "1m", "1.5s", "7d". */
export function stepText(ms: number): string {
  const parts: string[] = [];
  let rest = ms;
  for (const [unit, size] of [
    ['d', 86_400_000],
    ['h', 3_600_000],
    ['m', 60_000],
  ] as const) {
    const n = Math.floor(rest / size);
    if (n > 0) parts.push(`${String(n)}${unit}`);
    rest -= n * size;
  }
  if (rest > 0) parts.push(`${String(rest / 1000)}${SECOND}`);
  return parts.join(' ');
}

export interface RulePreviewProps {
  readonly draft: RuleDraft;
  /** This key's answer; null before it. */
  readonly data: Preview | null;
  readonly error: unknown;
  readonly fetching: boolean;
  /** Whether there is anything to run (the condition ref has run a text). */
  readonly runnable: boolean;
  /** The step before any class floor (planStepMs ?? interval), null when it does not read. */
  readonly candidateStepMs: number | null;
  /** The window presets (default true); false where the window is not the card's to set (#674). */
  readonly presets?: boolean;
}

export function RulePreview(p: RulePreviewProps): JSX.Element {
  const titleId = useId();
  const { search, window: win, dispatch } = useTimeContext();
  const c = p.draft.condition;
  const lines = previewThresholds(c, p.draft.severity, p.draft.for);
  const data = p.data;
  const plan = useMemo(() => {
    if (data === null) return null;
    const rateApplied = data.planned.language === 'promql' && data.planned.rateApplied;
    const fp = distinctPlan(
      'line',
      {
        kind: 'series',
        source: 'range',
        series: data.series,
        stepMs: data.stepMs,
        completeness: data.completeness,
      },
      {
        isolatedKey: null,
        title: ta('alerts.preview.chart', { ref: c.ref }),
        units: panelUnits(undefined, 'line', rateApplied),
        emptyAxes: true,
      },
    );
    if (fp.spec === null || fp.spec.kind !== 'line' || lines === undefined) return fp;
    return { ...fp, spec: { ...fp.spec, thresholds: lines } };
  }, [data, lines, c.ref]);
  const current = WINDOWS.find((w) => search.from === `now-${w.id}` && search.to === 'now')?.id;
  const step = p.candidateStepMs;
  const state = StateEncoding[severityState(p.draft.severity)];
  const title = ta('alerts.preview.title', { ref: c.ref });
  const noLine = c.type === 'change' || c.type === 'noData';
  const nowMs = win.toMs;

  let status: JSX.Element | null = null;
  if (p.error !== null && p.error !== undefined) {
    const msg = isApiError(p.error)
      ? p.error.fields.length > 0
        ? p.error.fields.map((f) => errorMessage(f.messageKey)).join('; ')
        : p.error.message
      : p.error instanceof Error
        ? p.error.message
        : '';
    status = (
      <p role="alert" className={cx(styles['previewError'])}>
        {ta('alerts.preview.failed', { message: msg })}
      </p>
    );
  } else if (!p.runnable) {
    status = <p className={cx(styles['hint'])}>{ta('alerts.preview.empty')}</p>;
  } else if (data !== null && data.series.length === 0) {
    status = <p className={cx(styles['hint'])}>{ta('alerts.preview.noSeries')}</p>;
  }

  return (
    <section
      className={cx(styles['card'], styles['previewCard'])}
      aria-labelledby={titleId}
      data-rule-card=""
      data-rule-preview=""
      data-threshold-lines={String(lines?.length ?? 0)}
    >
      <div className={cx(styles['cardHeader'])}>
        <h2 id={titleId} className={cx(styles['cardTitle'])}>
          {title}
        </h2>
        <span className={cx(styles['conditionChip'], state.className)}>
          {conditionChip(c, p.draft.severity, p.draft.for)}
        </span>
        <span className={cx(styles['spacer'])} />
        {data !== null && <PanelNotices title={title} completeness={data.completeness} />}
        {p.presets !== false && (
          <SegmentedControl<WindowId>
            label={ta('alerts.preview.window')}
            value={current ?? null}
            options={WINDOWS.map((w) => ({
              id: w.id,
              label: w.id,
              isDisabled:
                step !== null && !fitsPreview({ fromMs: nowMs - w.ms, toMs: nowMs }, step),
            }))}
            onChange={(id) => {
              dispatch({ type: 'setRange', from: `now-${id}`, to: 'now' });
            }}
          />
        )}
      </div>
      <div className={cx(styles['previewHost'])} aria-busy={p.fetching}>
        {plan !== null && plan.spec !== null && plan.data !== null && (
          <ChartFrame spec={plan.spec} data={plan.data} fetching={p.fetching} />
        )}
        {plan === null && <div className={cx(styles['previewEmpty'])} aria-hidden="true" />}
      </div>
      {status}
      <div className={cx(styles['previewFoot'])}>
        {step !== null && (
          <span className={cx(styles['stepNote'])}>
            {ta('alerts.preview.step', { step: stepText(data?.planned.stepMs ?? step) })}
          </span>
        )}
        {noLine && <span className={cx(styles['hint'])}>{ta('alerts.preview.noLine')}</span>}
      </div>
    </section>
  );
}
