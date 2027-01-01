/**
 * The Condition card (#528 §4.1, §4.5; ALR-100): the condition type (Threshold, Range, Change, No
 * data and SLO burn; Anomaly shown, disabled, described by why), the query it reads, the
 * comparison and its numbers as typed text, the timing (For, Keep firing for, Interval), whether
 * missing data is told of too (not for a No data condition), Hold while flapping and, folded away
 * unless it was changed, what a failing query does. SLO burn (#684 §4.3) reads an error-ratio query
 * with no comparison: its objective in per cent and its window pairs (`BurnWindowsField`). A 3 px
 * strip across the top is the severity's state colour, the colour the preview's threshold line
 * takes (`severityState`).
 */
import { useId, useState, type JSX } from 'react';
import type { ConditionType, DraftCondition, Policy, RuleDraft } from '../../alerts/draft';
import { BURN_PRESETS, DEFAULT_OBJECTIVE, DEFAULT_OP, POLICIES } from '../../alerts/draft';
import { severityState } from '../../alerts/condition';
import { durationMs } from '../../alerts/preview';
import { GONE_HOLD_MS } from '../../alerts/core/step';
import { ta, type AlertsMessageId } from '../../alerts/t';
import { formatSpan } from '../../i18n/span';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './Alerts.module.css';
import { BurnWindowsField } from './BurnWindowsField';

export interface ConditionBuilderProps {
  readonly draft: RuleDraft;
  readonly onChange: (patch: Partial<RuleDraft>) => void;
  /** The inline error of a target key (`condition:value`, `field:interval`, …), or null. */
  readonly errorOf: (key: string) => string | null;
}

type TypeOption = ConditionType | 'anomaly';

const OPS: Readonly<Record<ConditionType, readonly string[]>> = {
  threshold: ['above', 'below'],
  range: ['inside', 'outside'],
  change: ['increase', 'decrease'],
  noData: [],
  sloBurn: [],
};

const POLICY_LABEL: Readonly<Record<Policy, AlertsMessageId>> = {
  alert: 'alerts.policy.alert',
  ignore: 'alerts.policy.ignore',
  keepLast: 'alerts.policy.keepLast',
  ok: 'alerts.policy.ok',
};

/** When missing data is told of: after `for`, and three evaluations in a row at least (T16-003). */
export function noDataHint(d: Pick<RuleDraft, 'for' | 'interval'>): string {
  const wait = d.for === '0' ? 0 : durationMs(d.for);
  const interval = durationMs(d.interval);
  if (wait === null || interval === null) return ta('alerts.condition.tellNoDataHint');
  return wait >= 3 * interval
    ? ta('alerts.condition.tellNoDataAfter', { time: formatSpan(0, wait) })
    : ta('alerts.condition.tellNoDataChecks', { time: formatSpan(0, 3 * interval) });
}

/** What becomes of an alert that fires when its data stops: by the switch, and by `for` or three checks when they take longer than the hour. */
export function stoppedHint(d: Pick<RuleDraft, 'for' | 'interval' | 'noDataAlert'>): string {
  if (d.noDataAlert) return ta('alerts.condition.stoppedOn');
  const wait = d.for === '0' ? 0 : (durationMs(d.for) ?? 0);
  const checks = 2 * (durationMs(d.interval) ?? 0);
  const time = formatSpan(0, Math.max(wait, checks, GONE_HOLD_MS));
  return ta('alerts.condition.stoppedOff', { time });
}

export function ConditionBuilder({ draft, onChange, errorOf }: ConditionBuilderProps): JSX.Element {
  const titleId = useId();
  const anomalyWhy = useId();
  const tellHint = useId();
  const stopHint = useId();
  const c = draft.condition;
  const failError = errorOf('field:error');
  const [failOpen, setFailOpen] = useState(draft.error !== 'alert');
  const setCondition = (patch: Partial<DraftCondition>): void => {
    onChange({ condition: { ...c, ...patch } });
  };
  const setType = (type: ConditionType): void => {
    const op = OPS[type].includes(c.op) ? c.op : DEFAULT_OP[type];
    if (type === 'sloBurn' && c.windows.length === 0) {
      // Switching in starts from the Page preset at 99.9 %; switching out keeps the pairs in the
      // draft only (the spec of another type has none).
      setCondition({
        type,
        op,
        objective: c.objective === '' ? DEFAULT_OBJECTIVE : c.objective,
        windows: BURN_PRESETS.page,
      });
      return;
    }
    setCondition({ type, op });
  };
  const state = StateEncoding[severityState(draft.severity)];
  const field = (name: 'value' | 'low' | 'high' | 'by', label: AlertsMessageId): JSX.Element => (
    <div data-target={`condition:${name}`} className={cx(styles['numberField'])}>
      <TextField
        label={ta(label)}
        value={c[name]}
        mono
        inputMode="decimal"
        autoComplete="off"
        onChange={(v) => {
          setCondition({ [name]: v });
        }}
        error={errorOf(`condition:${name}`)}
      />
    </div>
  );
  const duration = (
    key: 'for' | 'keepFiringFor' | 'interval',
    label: AlertsMessageId,
  ): JSX.Element => (
    <div data-target={`field:${key}`} className={cx(styles['durationField'], styles['inline'])}>
      <TextField
        label={ta(label)}
        value={draft[key]}
        mono
        autoComplete="off"
        placeholder={ta('alerts.condition.durationHint')}
        onChange={(v) => {
          onChange({ [key]: v });
        }}
        error={errorOf(`field:${key}`)}
      />
    </div>
  );
  const refs = draft.queries.map((q) => ({
    id: q.ref,
    label: q.kind === 'expression' && q.text !== '' ? `${q.ref} · ${q.text}` : q.ref,
  }));
  const ops = OPS[c.type].map((op) => ({
    id: op,
    label: ta(`alerts.condition.${op}` as AlertsMessageId),
  }));
  const policies = POLICIES.map((p) => ({ id: p, label: ta(POLICY_LABEL[p]) }));
  const noData = c.type === 'noData';
  const burn = c.type === 'sloBurn';

  return (
    <section
      className={cx(styles['card'], styles['conditionCard'])}
      aria-labelledby={titleId}
      data-rule-card=""
      data-target="conditionCard"
    >
      <span
        className={cx(styles['strip'], state.className)}
        data-condition-strip=""
        aria-hidden="true"
      />
      <h2 id={titleId} className={cx(styles['cardTitle'])}>
        {ta('alerts.condition.title')}
      </h2>
      <SegmentedControl<TypeOption>
        label={ta('alerts.condition.type')}
        value={c.type}
        options={[
          { id: 'threshold', label: ta('alerts.condition.threshold') },
          { id: 'range', label: ta('alerts.condition.range') },
          { id: 'change', label: ta('alerts.condition.change') },
          { id: 'noData', label: ta('alerts.condition.noData') },
          {
            id: 'anomaly',
            label: ta('alerts.condition.anomaly'),
            isDisabled: true,
            describedBy: anomalyWhy,
          },
          { id: 'sloBurn', label: ta('alerts.condition.sloBurn') },
        ]}
        onChange={(v) => {
          if (v !== 'anomaly') setType(v);
        }}
      />
      <p className={cx(styles['why'])}>
        <span id={anomalyWhy}>{ta('alerts.condition.anomalyWhy')}</span>
      </p>
      <div className={cx(styles['whenRow'])}>
        <span className={cx(styles['whenWord'])}>{ta('alerts.condition.when')}</span>
        <div data-target="condition:ref" className={cx(styles['refField'])}>
          <Select
            label={ta('alerts.condition.ref')}
            value={c.ref}
            options={refs}
            onChange={(ref) => {
              setCondition({ ref });
            }}
            error={errorOf('condition:ref')}
          />
        </div>
        {!noData && !burn && (
          <div data-target="condition:op" className={cx(styles['opField'])}>
            <Select
              label={ta('alerts.condition.op')}
              value={c.op === '' ? null : c.op}
              options={ops}
              onChange={(op) => {
                setCondition({ op });
              }}
              error={errorOf('condition:op')}
            />
          </div>
        )}
        {c.type === 'threshold' && field('value', 'alerts.condition.value')}
        {c.type === 'range' && (
          <>
            {field('low', 'alerts.condition.low')}
            {field('high', 'alerts.condition.high')}
          </>
        )}
        {c.type === 'change' && (
          <>
            {field('by', 'alerts.condition.by')}
            <div data-target="condition:byMode" className={cx(styles['opField'])}>
              <Select
                label={ta('alerts.condition.byMode')}
                value={c.byMode}
                options={[
                  { id: 'absolute', label: ta('alerts.condition.absolute') },
                  { id: 'percent', label: ta('alerts.condition.percent') },
                ]}
                onChange={(byMode) => {
                  setCondition({ byMode });
                }}
              />
            </div>
          </>
        )}
        {burn && (
          <div data-target="condition:objective" className={cx(styles['numberField'])}>
            <TextField
              label={ta('alerts.burn.objective')}
              value={c.objective}
              mono
              inputMode="decimal"
              autoComplete="off"
              onChange={(objective) => {
                setCondition({ objective });
              }}
              error={errorOf('condition:objective')}
            />
          </div>
        )}
        {burn && (
          <span className={cx(styles['whenWord'])} aria-hidden="true">
            {ta('alerts.burn.objectiveUnit')}
          </span>
        )}
        {(c.type === 'change' || noData) && (
          <div
            data-target="condition:over"
            className={cx(styles['durationField'], styles['inline'])}
          >
            <TextField
              label={ta(noData ? 'alerts.condition.noDataFor' : 'alerts.condition.over')}
              value={c.over}
              mono
              autoComplete="off"
              onChange={(over) => {
                setCondition({ over });
              }}
              error={errorOf('condition:over')}
            />
          </div>
        )}
      </div>
      {burn && <p className={cx(styles['hint'])}>{ta('alerts.burn.ratioHint')}</p>}
      {burn && (
        <BurnWindowsField
          windows={c.windows}
          onChange={(windows) => {
            setCondition({ windows });
          }}
          errorOf={errorOf}
        />
      )}
      <div className={cx(styles['timingRow'])}>
        {duration('for', 'alerts.condition.for')}
        {duration('keepFiringFor', 'alerts.condition.keepFiringFor')}
        {duration('interval', 'alerts.condition.interval')}
      </div>
      {!noData && (
        <div data-target="field:noData" className={cx(styles['dampingField'])}>
          <Checkbox
            isSelected={draft.noDataAlert}
            aria-describedby={`${tellHint} ${stopHint}`}
            onChange={(noDataAlert) => {
              onChange({ noDataAlert });
            }}
          >
            {ta('alerts.condition.tellNoData')}
          </Checkbox>
          <span id={tellHint} className={cx(styles['hint'])}>
            {noDataHint(draft)}
          </span>
          <span id={stopHint} className={cx(styles['hint'])}>
            {stoppedHint(draft)}
          </span>
        </div>
      )}
      <div className={cx(styles['dampingField'])}>
        <Checkbox
          isSelected={draft.damping}
          onChange={(damping) => {
            onChange({ damping });
          }}
        >
          {ta('alerts.condition.damping')}
        </Checkbox>
        <span className={cx(styles['hint'])}>{ta('alerts.condition.dampingHint')}</span>
      </div>
      <details
        className={cx(styles['failing'])}
        open={failOpen || failError !== null}
        onToggle={(e) => {
          setFailOpen(e.currentTarget.open);
        }}
      >
        <summary>{ta('alerts.condition.errorPolicy')}</summary>
        <div data-target="field:error" className={cx(styles['policyField'], styles['inline'])}>
          <Select
            label={ta('alerts.condition.errorPolicy')}
            value={draft.error}
            options={policies}
            onChange={(p) => {
              onChange({ error: p });
            }}
            error={failError}
          />
        </div>
      </details>
    </section>
  );
}
