/**
 * The panel editor's settings of the step (#888, ADR-0092): a query's Data interval and the panel's
 * Minimum step, each a duration from 15 s to 1 d or one variable. A text goes to the draft on Enter,
 * Escape or the save keys, or when focus leaves the field, so a name half typed asks for nothing.
 */
import { useId, useState, type JSX } from 'react';
import { isInterval } from '../../boards/stepInterval';
import { tp } from '../../boards/t';
import { formatSpan } from '../../i18n/span';
import { cx } from '../../kit/cx';
import { TextField } from '../../kit/TextField';
import styles from './StepFields.module.css';

interface StepFieldProps {
  readonly value: string | undefined;
  readonly error: string | null;
  readonly readOnly: boolean;
  /** The new text; undefined removes the setting. */
  readonly onChange: (next: string | undefined) => void;
}

function StepField(
  p: StepFieldProps & { label: string; hint: string; helpId: string },
): JSX.Element {
  const saved = p.value ?? '';
  const [text, setText] = useState(saved);
  const [seen, setSeen] = useState(saved);
  if (seen !== saved) {
    setSeen(saved);
    setText(saved);
  }
  const commit = (): void => {
    const next = text.trim();
    setText(next);
    if (!p.readOnly && next !== saved) p.onChange(next === '' ? undefined : next);
  };
  return (
    <TextField
      label={p.label}
      aria-describedby={p.helpId}
      mono
      value={text}
      onChange={setText}
      onBlur={commit}
      onKeyDown={(e) => {
        const save = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's';
        if (e.key === 'Enter' || e.key === 'Escape' || save) commit();
        // The dialog's own Escape still closes it.
        e.continuePropagation();
      }}
      error={
        p.error ??
        (saved === '' || isInterval(saved) ? null : tp('field.board.panel.minStep.invalid'))
      }
      placeholder={p.hint}
      isReadOnly={p.readOnly}
      autoComplete="off"
    />
  );
}

/** How often a query's data arrives; `queryRef`: its letter on a panel of several queries. */
export function DataIntervalField({
  queryRef,
  ...p
}: StepFieldProps & { queryRef: string | null }): JSX.Element {
  const helpId = useId();
  return (
    <div>
      <div className={styles['interval']}>
        <StepField
          {...p}
          helpId={helpId}
          label={
            queryRef === null ? tp('step.interval') : tp('step.intervalRef', { ref: queryRef })
          }
          hint={tp('step.interval.hint')}
        />
      </div>
      <p id={helpId} className={styles['help']}>
        {tp('step.interval.help')}
      </p>
    </div>
  );
}

/** The panel's least step, and the step it has now (`stepMs`; null before an answer). */
export function MinStepField({
  stepMs,
  instant,
  ...p
}: StepFieldProps & {
  readonly stepMs: number | null;
  /** The panel asks for one moment: its step sets the rate windows only. */
  readonly instant: boolean;
}): JSX.Element {
  const helpId = useId();
  return (
    <>
      <div className={styles['interval']}>
        <StepField {...p} helpId={helpId} label={tp('step.min')} hint={tp('step.min.hint')} />
      </div>
      <p className={styles['now']} role="status" data-step-now="">
        {stepMs === null
          ? null
          : tp(instant ? 'step.nowAt' : 'step.now', { step: formatSpan(0, stepMs) })}
      </p>
      <p id={helpId} className={cx(styles['help'], styles['whole'])}>
        {tp('step.min.help')}
      </p>
    </>
  );
}
