/**
 * The Condition card (#528 §4.1, §4.5; ALR-100): the condition type (Threshold, Range, Change and
 * No data; Anomaly and SLO burn shown, disabled, each described by why), the query it reads, the
 * comparison and its numbers as typed text, the timing (For, Keep firing for, Interval), the No
 * data and Error policies and Hold while flapping. A 3 px strip across the top is the severity's
 * state colour, the colour the preview's threshold line takes (`severityState`).
 */
import { useId, type JSX } from 'react';
import type { ConditionType, DraftCondition, Policy, RuleDraft } from '../../alerts/draft';
import { DEFAULT_OP, POLICIES } from '../../alerts/draft';
import { severityState } from '../../alerts/condition';
import { t, type MessageId } from '../../i18n/t';
import { Checkbox } from '../../kit/Checkbox';
import { cx } from '../../kit/cx';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './Alerts.module.css';

export interface ConditionBuilderProps {
  readonly draft: RuleDraft;
  readonly onChange: (patch: Partial<RuleDraft>) => void;
  /** The inline error of a target key (`condition:value`, `field:interval`, …), or null. */
  readonly errorOf: (key: string) => string | null;
}

type TypeOption = ConditionType | 'anomaly' | 'sloBurn';

const OPS: Readonly<Record<ConditionType, readonly string[]>> = {
  threshold: ['above', 'below'],
  range: ['inside', 'outside'],
  change: ['increase', 'decrease'],
  noData: [],
};

const POLICY_LABEL: Readonly<Record<Policy, MessageId>> = {
  alert: 'alerts.policy.alert',
  ignore: 'alerts.policy.ignore',
  keepLast: 'alerts.policy.keepLast',
  ok: 'alerts.policy.ok',
};

export function ConditionBuilder({ draft, onChange, errorOf }: ConditionBuilderProps): JSX.Element {
  const titleId = useId();
  const anomalyWhy = useId();
  const sloWhy = useId();
  const c = draft.condition;
  const setCondition = (patch: Partial<DraftCondition>): void => {
    onChange({ condition: { ...c, ...patch } });
  };
  const setType = (type: ConditionType): void => {
    setCondition({ type, op: OPS[type].includes(c.op) ? c.op : DEFAULT_OP[type] });
  };
  const state = StateEncoding[severityState(draft.severity)];
  const field = (name: 'value' | 'low' | 'high' | 'by', label: MessageId): JSX.Element => (
    <div data-target={`condition:${name}`} className={cx(styles['numberField'])}>
      <TextField
        label={t(label)}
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
  const duration = (key: 'for' | 'keepFiringFor' | 'interval', label: MessageId): JSX.Element => (
    <div data-target={`field:${key}`} className={cx(styles['durationField'], styles['inline'])}>
      <TextField
        label={t(label)}
        value={draft[key]}
        mono
        autoComplete="off"
        placeholder={t('alerts.condition.durationHint')}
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
    label: t(`alerts.condition.${op}` as MessageId),
  }));
  const policies = POLICIES.map((p) => ({ id: p, label: t(POLICY_LABEL[p]) }));
  const noData = c.type === 'noData';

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
        {t('alerts.condition.title')}
      </h2>
      <SegmentedControl<TypeOption>
        label={t('alerts.condition.type')}
        value={c.type}
        options={[
          { id: 'threshold', label: t('alerts.condition.threshold') },
          { id: 'range', label: t('alerts.condition.range') },
          { id: 'change', label: t('alerts.condition.change') },
          { id: 'noData', label: t('alerts.condition.noData') },
          {
            id: 'anomaly',
            label: t('alerts.condition.anomaly'),
            isDisabled: true,
            describedBy: anomalyWhy,
          },
          {
            id: 'sloBurn',
            label: t('alerts.condition.sloBurn'),
            isDisabled: true,
            describedBy: sloWhy,
          },
        ]}
        onChange={(v) => {
          if (v !== 'anomaly' && v !== 'sloBurn') setType(v);
        }}
      />
      <p className={cx(styles['why'])}>
        <span id={anomalyWhy}>{t('alerts.condition.anomalyWhy')}</span>
        <span aria-hidden="true"> · </span>
        <span id={sloWhy}>{t('alerts.condition.sloBurnWhy')}</span>
      </p>
      <div className={cx(styles['whenRow'])}>
        <span className={cx(styles['whenWord'])}>{t('alerts.condition.when')}</span>
        <div data-target="condition:ref" className={cx(styles['refField'])}>
          <Select
            label={t('alerts.condition.ref')}
            value={c.ref}
            options={refs}
            onChange={(ref) => {
              setCondition({ ref });
            }}
            error={errorOf('condition:ref')}
          />
        </div>
        {!noData && (
          <div data-target="condition:op" className={cx(styles['opField'])}>
            <Select
              label={t('alerts.condition.op')}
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
                label={t('alerts.condition.byMode')}
                value={c.byMode}
                options={[
                  { id: 'absolute', label: t('alerts.condition.absolute') },
                  { id: 'percent', label: t('alerts.condition.percent') },
                ]}
                onChange={(byMode) => {
                  setCondition({ byMode });
                }}
              />
            </div>
          </>
        )}
        {(c.type === 'change' || noData) && (
          <div
            data-target="condition:over"
            className={cx(styles['durationField'], styles['inline'])}
          >
            <TextField
              label={t(noData ? 'alerts.condition.noDataFor' : 'alerts.condition.over')}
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
      <div className={cx(styles['timingRow'])}>
        {duration('for', 'alerts.condition.for')}
        {duration('keepFiringFor', 'alerts.condition.keepFiringFor')}
        {duration('interval', 'alerts.condition.interval')}
      </div>
      <div className={cx(styles['timingRow'])}>
        <div data-target="field:noData" className={cx(styles['policyField'], styles['inline'])}>
          <Select
            label={t('alerts.condition.noDataPolicy')}
            value={noData ? null : draft.noData}
            placeholder={t('alerts.condition.doesNotApply')}
            options={policies}
            isDisabled={noData}
            onChange={(p) => {
              onChange({ noData: p });
            }}
            error={errorOf('field:noData')}
          />
        </div>
        <div data-target="field:error" className={cx(styles['policyField'], styles['inline'])}>
          <Select
            label={t('alerts.condition.errorPolicy')}
            value={draft.error}
            options={policies}
            onChange={(p) => {
              onChange({ error: p });
            }}
            error={errorOf('field:error')}
          />
        </div>
        <div className={cx(styles['dampingField'])}>
          <Checkbox
            isSelected={draft.damping}
            onChange={(damping) => {
              onChange({ damping });
            }}
          >
            {t('alerts.condition.damping')}
          </Checkbox>
          <span className={cx(styles['hint'])}>{t('alerts.condition.dampingHint')}</span>
        </div>
      </div>
    </section>
  );
}
