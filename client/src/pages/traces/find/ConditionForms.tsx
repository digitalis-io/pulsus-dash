/** The two kinds of conditions that are typed: a text that something contains, and how much it is. */
import { useState, type JSX } from 'react';
import { tf } from '../../../i18n/messages.tracesFind';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { TextField } from '../../../kit/TextField';
import type { Field } from '../../../traces/query/field';
import type { Bound, Range } from '../../../traces/query/read';
import { durationText, valueOf, type Value } from '../../../traces/query/value';
import styles from './FindPage.module.css';

const submit = (f: () => void) => (e: { preventDefault: () => void }) => {
  e.preventDefault();
  f();
};

export function TextForm({
  text,
  onText,
}: {
  readonly text: string;
  readonly onText: (text: string) => void;
}): JSX.Element {
  const [typed, setTyped] = useState(text);
  return (
    <form
      className={cx(styles['form'])}
      onSubmit={submit(() => {
        if (typed !== '') onText(typed);
      })}
    >
      <TextField label={tf('contains.label')} value={typed} onChange={setTyped} autoFocus />
      <Button type="submit" isDisabled={typed === ''}>
        {tf('apply')}
      </Button>
    </form>
  );
}

/** Durations that are asked for most: 100 ms to 5 s. */
const QUICK = [1e8, 5e8, 1e9, 2e9, 5e9].map((ns) => durationText(ns) ?? '');

/** What was typed, null: nothing, undefined: no such value. */
function read(text: string, isDuration: boolean): Value | null | undefined {
  const signs = text.replace(/\s+/g, '');
  // As the page writes numbers: between thousands. Any other one stands before a part of one.
  const own = /^[+-]?[1-9]\d{0,2}(?:,\d{3})+(?![\d,])/.test(signs)
    ? signs.replaceAll(',', '')
    : signs.replace(',', '.');
  if (own === '') return null;
  const types = isDuration ? (['duration'] as const) : (['int', 'float', 'duration'] as const);
  return types.map((t) => valueOf(t, own)).find((v) => v !== null);
}

export function SizeForm(p: {
  readonly isDuration: boolean;
  readonly field: Field;
  readonly now: Range | null;
  readonly onRange: (r: Range) => void;
}): JSX.Element {
  const { now, isDuration, field } = p;
  const [over, setOver] = useState(now?.min?.value.value ?? '');
  const [under, setUnder] = useState(now?.max?.value.value ?? '');
  const [bad, setBad] = useState<string | null>(null);
  const put = (min: string, max: string): void => {
    const [a, b] = [read(min, isDuration), read(max, isDuration)];
    const wrong = a === undefined ? min : b === undefined ? max : null;
    setBad(wrong);
    if (wrong !== null || (a == null && b == null)) return;
    // An end that nobody changed keeps whether it is inside.
    const end = (v: Value, was: Bound | undefined): Bound => ({
      value: v,
      closed: was?.value.value === v.value && was.closed,
    });
    p.onRange({
      kind: 'range',
      field,
      ...(a == null ? {} : { min: end(a, now?.min) }),
      ...(b == null ? {} : { max: end(b, now?.max) }),
    });
  };
  return (
    <form
      className={cx(styles['form'])}
      onSubmit={submit(() => {
        put(over, under);
      })}
    >
      {isDuration && (
        <div className={cx(styles['quick'])} role="group" aria-label={tf('size.quick')}>
          <span>{tf('size.quick')}</span>
          {QUICK.map((q) => (
            <Button
              key={q}
              className={cx(styles['small'])}
              aria-pressed={now?.min?.value.value === q}
              onPress={() => {
                setOver(q);
                put(q, under);
              }}
            >
              {q}
            </Button>
          ))}
        </div>
      )}
      <div className={cx(styles['pair'])}>
        <TextField label={tf('size.over')} value={over} onChange={setOver} />
        <TextField label={tf('size.under')} value={under} onChange={setUnder} />
        <Button type="submit" isDisabled={over.trim() === '' && under.trim() === ''}>
          {tf('apply')}
        </Button>
      </div>
      <p>{tf(isDuration ? 'size.hint.duration' : 'size.hint.number')}</p>
      {bad !== null && <p role="alert">{tf('size.bad', { text: bad })}</p>}
    </form>
  );
}
