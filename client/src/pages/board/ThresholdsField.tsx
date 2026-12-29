/**
 * The panel editor's Thresholds (plan #64 Part B §3.10, §4.6), and those of an override's fields (#422, T28 §4.2): up to 8
 * steps, each a value, a state and a label, and the direction in which values are worse. On a kind whose values have
 * limits the numbers are values or percents of them (`percent`). Every change goes to the
 * draft at once. The Value text is the row's own: an unparsable text stores NaN and shows "Enter a
 * number", and a value out of the range (0, or 1e-9 to 1e15 in size) is stored as typed and shows
 * the range error; the save then stops on the draft's check (§4.6). Rows are memoised by index, so
 * a keystroke renders one row (R5). When the field mounts (the editor opens), its rows are revealed
 * over the next animation frames, two at a time (`useRevealedRows`), so opening the editor on a panel
 * with 8 thresholds is not one long task (`bench:rooms-long-tasks`, as the PromQL editor view mounts
 * a frame after its field); a row added after that renders at once.
 */
import { memo, useCallback, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { inMode, unsayable, type PercentRange } from '../../boards/fieldJudges';
import { MAX_THRESHOLD_STEPS } from '../../boards/fields';
import { inThresholdRange } from '../../boards/spec';
import { fieldMessage } from '../../boards/fieldMessages';
import { tp } from '../../boards/t';
import type { Unit } from '../../engine/api';
import { formatValue } from '../../i18n/format';
import { t, type MessageId } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { IconButton } from '../../kit/IconButton';
import { SegmentedControl } from '../../kit/SegmentedControl';
import { Select } from '../../kit/Select';
import { TextField } from '../../kit/TextField';
import {
  displayText,
  inValues,
  percentAt,
  type Thresholds,
  type ThresholdStep,
} from '../../vis/thresholds';
import { useRevealedRows } from './afterFirstFrame';
import styles from './Board.module.css';
import { Segmented } from './StyleFields';

export interface ThresholdsFieldProps {
  readonly value: Thresholds | undefined;
  /** undefined removes them. */
  readonly onChange: (t: Thresholds | undefined) => void;
  /** Field errors of the last invalid save, by pointer suffix under the thresholds. */
  readonly errorAt: (suffix: string) => string | null;
  readonly unit: Unit; // the preview frame's unit, else { kind: 'none' }: label placeholders
  readonly readOnly: boolean;
  /** What percents are of here; absent: the kind takes values only. */
  readonly percent?: PercentRange;
  /** Those of an override's fields, whose card has their name and their Remove. */
  readonly own?: true;
}

/** What Add threshold starts with. */
export const FIRST_STEPS: Thresholds = {
  direction: 'above',
  steps: [{ value: 0, state: 'degraded', label: '' }],
};

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

/** The value of a Value text: a finite number, else NaN. */
function parse(text: string): number {
  const s = text.trim();
  if (!NUMBER.test(s)) return NaN;
  const v = Number(s);
  return Number.isFinite(v) ? v : NaN;
}

const textOf = (v: number): string => (Number.isNaN(v) ? '' : String(v));

const STATES: readonly { id: ThresholdStep['state']; label: MessageId }[] = [
  { id: 'watch', label: 'state.watch' },
  { id: 'degraded', label: 'state.degraded' },
  { id: 'failing', label: 'state.failing' },
];

interface RowProps {
  readonly index: number;
  readonly step: ThresholdStep;
  /** Without a label of its own. */
  readonly placeholder: string;
  readonly percent: boolean;
  /** What a percent under 0 or over 100 is. */
  readonly outside: string | null;
  readonly readOnly: boolean;
  readonly valueError: string | null;
  readonly stateError: string | null;
  readonly labelError: string | null;
  readonly onStep: (index: number, patch: Partial<ThresholdStep>) => void;
  readonly onRemove: (index: number) => void;
}

const ThresholdRow = memo(function ThresholdRow(p: RowProps): JSX.Element {
  const [text, setText] = useState(() => textOf(p.step.value));
  // The value this row last stored or saw. Another value from outside (a reset, an undo) re-seeds
  // the text unless the text already reads as it ("adjust state during render").
  const [seen, setSeen] = useState(p.step.value);
  if (!Object.is(seen, p.step.value)) {
    setSeen(p.step.value);
    if (Number(text) !== p.step.value) setText(textOf(p.step.value));
  }
  const parsed = parse(text);
  const local = Number.isNaN(parsed)
    ? t('editor.threshold.valueInvalid')
    : p.percent && (parsed < 0 || parsed > 100)
      ? (p.outside ?? fieldMessage('board.thresholds.value.invalid'))
      : inThresholdRange(parsed)
        ? null
        : fieldMessage('board.thresholds.value.range');
  const n = p.index + 1;
  return (
    <div className={cx(styles['thresholdRow'])} data-threshold-row={n}>
      <TextField
        label={p.percent ? tp('thresholds.percent') : t('editor.threshold.value')}
        value={text}
        inputMode="decimal"
        autoComplete="off"
        isReadOnly={p.readOnly}
        error={local ?? p.valueError}
        onChange={(next) => {
          setText(next);
          const v = parse(next);
          setSeen(v);
          p.onStep(p.index, { value: v });
        }}
      />
      <Select
        label={t('editor.threshold.state')}
        value={p.step.state}
        options={STATES.map((s) => ({ id: s.id, label: t(s.label) }))}
        onChange={(state) => {
          p.onStep(p.index, { state });
        }}
        error={p.stateError}
        isDisabled={p.readOnly}
      />
      <TextField
        label={t('editor.threshold.label')}
        value={p.step.label}
        placeholder={p.placeholder}
        autoComplete="off"
        isReadOnly={p.readOnly}
        error={p.labelError}
        onChange={(label) => {
          p.onStep(p.index, { label });
        }}
      />
      <IconButton
        icon="x"
        aria-label={t('editor.threshold.remove', { n })}
        isDisabled={p.readOnly}
        onPress={() => {
          p.onRemove(p.index);
        }}
      />
    </div>
  );
});

/** The finite step values, or [0] when there is none. */
function finiteValues(steps: readonly ThresholdStep[]): number[] {
  const vs = steps.map((s) => s.value).filter((v) => Number.isFinite(v));
  return vs.length === 0 ? [0] : vs;
}

/** What a new step has under or over the others: the next whole number, or in percent halfway to the end. */
function nextValue({ direction, mode, steps }: Thresholds): number {
  const above = direction === 'above';
  const last = above ? Math.max(...finiteValues(steps)) : Math.min(...finiteValues(steps));
  if (mode === undefined) return above ? last + 1 : last - 1;
  return above ? (last + 100) / 2 : last / 2;
}

const PERCENT: Unit = { kind: 'percent' };

/** What the percents are of, in words; what is missing to know it. */
function rangeText(of: PercentRange, unit: Unit): string {
  if (typeof of === 'string') return tp(`thresholds.${of}`);
  return tp('thresholds.of', { min: formatValue(of.min, unit), max: formatValue(of.max, unit) });
}

export function ThresholdsField(p: ThresholdsFieldProps): JSX.Element {
  // The latest props, so the row callbacks stay the same across renders (memoised rows).
  const latest = useRef(p);
  useLayoutEffect(() => {
    latest.current = p;
  });
  const onStep = useCallback((index: number, patch: Partial<ThresholdStep>) => {
    const v = latest.current.value;
    if (v === undefined) return;
    latest.current.onChange({
      ...v,
      steps: v.steps.map((s, k) => (k === index ? { ...s, ...patch } : s)),
    });
  }, []);
  const onRemove = useCallback((index: number) => {
    const v = latest.current.value;
    if (v === undefined) return;
    const steps = v.steps.filter((_, k) => k !== index);
    latest.current.onChange(steps.length === 0 ? undefined : { ...v, steps });
  }, []);
  const v = p.value;
  const steps = v?.steps ?? [];
  const shown = useRevealedRows(steps.length);
  const full = steps.length >= MAX_THRESHOLD_STEPS;
  const add = (): void => {
    if (v === undefined) {
      p.onChange(FIRST_STEPS);
      return;
    }
    p.onChange({
      ...v,
      steps: [...v.steps, { value: nextValue(v), state: 'degraded', label: '' }],
    });
  };
  // Said once Percent was asked for, until each step has one.
  const [asked, setAsked] = useState(false);
  const stuck = asked && v !== undefined ? unsayable(v, p.percent ?? 'limits') : null;
  const stepsError = p.errorAt('/steps') ?? p.errorAt('/mode');
  const percent = v?.mode === 'percent';
  // The text that a step without a label has on the chart: its value, where a percent has one.
  const placeholderOf = (s: ThresholdStep): string => {
    const at: Thresholds = { direction: v?.direction ?? 'above', steps: [{ ...s, label: '' }] };
    const inForce = percent && typeof p.percent === 'object' ? inValues(at, p.percent) : at;
    const unit = percent && inForce === at ? PERCENT : p.unit;
    return displayText(inForce, inForce.steps[0] ?? s, unit);
  };
  // A number that Min and Max don't take in is no percent of them: which number it is, as it may have been typed as one.
  const outsideOf = ({ value }: ThresholdStep): string | null => {
    const of = p.percent;
    if (!percent || typeof of !== 'object' || !(value < 0 || value > 100)) return null;
    return tp(value > 100 ? 'thresholds.overMax' : 'thresholds.underMin', {
      percent: String(value),
      value: formatValue(percentAt(value, of.min, of.max), p.unit),
    });
  };
  return (
    <fieldset
      className={cx(styles['thresholds'])}
      data-thresholds={p.own === true ? 'own' : ''}
      aria-label={p.own === true ? t('editor.thresholds') : undefined}
    >
      {p.own !== true && (
        <legend className={cx(styles['thresholdsTitle'])}>{t('editor.thresholds')}</legend>
      )}
      {v !== undefined && (
        <div className={cx(styles['thresholdsHow'])}>
          <Select
            label={t('editor.threshold.direction')}
            value={v.direction}
            options={[
              { id: 'above', label: t('editor.threshold.above') },
              { id: 'below', label: t('editor.threshold.below') },
            ]}
            onChange={(direction) => {
              p.onChange({ ...v, direction });
            }}
            error={p.errorAt('/direction')}
            isDisabled={p.readOnly}
          />
          {p.percent !== undefined && (
            <Segmented label={tp('thresholds.in')}>
              <SegmentedControl<'values' | 'percent'>
                label={tp('thresholds.in')}
                options={[
                  { id: 'values', label: tp('thresholds.values') },
                  { id: 'percent', label: tp('thresholds.percent') },
                ]}
                value={percent ? 'percent' : 'values'}
                isDisabled={p.readOnly}
                onChange={(to) => {
                  setAsked(to === 'percent');
                  if (to === 'percent' && unsayable(v, p.percent ?? 'limits') !== null) return;
                  p.onChange(inMode(v, to === 'percent', p.percent ?? 'limits'));
                }}
              />
            </Segmented>
          )}
        </div>
      )}
      {stuck !== null && (
        <p className={cx(styles['thresholdsNote'])} role="status">
          {tp('thresholds.unsayable', { value: String(stuck) })}
        </p>
      )}
      {percent && p.percent !== undefined && (
        <p
          className={cx(styles['thresholdsNote'])}
          data-percent-of={typeof p.percent === 'string' ? p.percent : ''}
          role="status"
        >
          {rangeText(p.percent, p.unit)}
        </p>
      )}
      {steps.slice(0, shown).map((s, k) => (
        <ThresholdRow
          // By index: the value is what a row edits, so it cannot be the key.
          key={k}
          index={k}
          step={s}
          placeholder={placeholderOf(s)}
          percent={percent}
          outside={outsideOf(s)}
          readOnly={p.readOnly}
          valueError={p.errorAt(`/steps/${String(k)}/value`)}
          stateError={p.errorAt(`/steps/${String(k)}/state`)}
          labelError={p.errorAt(`/steps/${String(k)}/label`)}
          onStep={onStep}
          onRemove={onRemove}
        />
      ))}
      {stepsError !== null && <p className={cx(styles['thresholdsError'])}>{stepsError}</p>}
      <div className={cx(styles['thresholdsActions'])}>
        <Button onPress={add} isDisabled={p.readOnly || full}>
          {t('editor.threshold.add')}
        </Button>
        {full && (
          <p className={cx(styles['thresholdsNote'])}>
            {t('editor.threshold.full', { n: MAX_THRESHOLD_STEPS })}
          </p>
        )}
      </div>
    </fieldset>
  );
}
