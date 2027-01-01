/** A filter by a part of the value, or by a pattern (T09 §4.9), with how much of the metric it lets through. */
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import { isApiError } from '../../../../api/types';
import type { PromEdit } from '../../../../editor/lang/promql/edit';
import type { Matcher } from '../../../../editor/lang/promql/read';
import { patternOf } from '../../../../editor/lang/promql/values';
import { matchersOf } from '../../../../explore/prom/asked';
import { useRested } from '../../../../explore/lists/rest';
import { useFacets } from '../../../../explore/prom/reads';
import { patternWords, type PatternHow } from '../../../../explore/prom/words';
import { count, whyNot } from '../../../../i18n/messages.promPage';
import { ts } from '../../../../i18n/messages.promSteps';
import { Button } from '../../../../kit/Button';
import { cx } from '../../../../kit/cx';
import { SmallButton } from '../../browse/TrayRow';
import { atOf, type Browsing } from '../browsing';
import { Choice } from './fields';
import styles from './fields.module.css';

const HOWS = ['contains', 'starts', 'ends', 'matches'] as const;

export interface PatternFormProps {
  readonly b: Browsing;
  readonly label: string;
  /** The condition that is changed; null for a new one. */
  readonly old: Matcher | null;
  /** What was looked for in the list. */
  readonly words: string;
  readonly onDone: () => void;
}

export function PatternForm({ b, label, old, words, onDone }: PatternFormProps): JSX.Element {
  const start = old?.value == null ? null : patternWords(old.value);
  const [how, setHow] = useState<PatternHow>(start?.how ?? 'contains');
  const [text, setText] = useState(start?.text ?? words);
  const [not, setNot] = useState(old?.op.startsWith('!') ?? false);
  const field = useRef<HTMLInputElement>(null);
  const id = useId();
  const isBegun = useRef(false);
  useEffect(() => {
    // Once: not again when the cards are unfolded.
    if (!isBegun.current) field.current?.focus();
    isBegun.current = true;
  }, []);

  const value = text === '' ? '' : patternOf({ how, text });
  const rested = useRested(value, false);
  const [s] = b.selectors;
  // Whatever else is asked of the label stays beside it.
  const kept = matchersOf(s).filter(
    (m) => old === null || m.label !== label || m.value !== old.value || m.op !== old.op,
  );
  const [all, read] = useFacets(
    b.scope,
    s?.metric == null
      ? []
      : [
          { metric: s.metric, matchers: kept },
          ...(rested === ''
            ? []
            : [
                {
                  metric: s.metric,
                  matchers: [
                    ...kept,
                    { label, op: not ? ('!~' as const) : ('=~' as const), value: rested },
                  ],
                },
              ]),
        ],
  );
  const isRead = rested === value && rested !== '';
  const isBad = isRead && isApiError(read?.error, 'invalid');

  const edits: readonly PromEdit[] = [
    ...(old?.value == null
      ? []
      : [{ do: 'condition' as const, label, op: old.op, value: old.value, ...atOf(b.at) }]),
    { do: 'pattern', label, how, text, not, on: true, ...atOf(b.at) },
  ];
  const tried = text === '' ? null : b.may(`pattern ${JSON.stringify(edits)}`, ...edits);
  const no = tried?.ok === false ? tried.reason : null;
  const isReady = text !== '' && !isBad && no === null;
  const says = isBad
    ? ts('pattern.bad')
    : no !== null
      ? whyNot(no)
      : isRead && read?.data !== undefined && all?.data !== undefined
        ? ts('pattern.n', { n: count(read.data.matched), all: count(all.data.matched) })
        : '';
  return (
    // Escape in any of its fields.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      className={cx(styles['pattern'])}
      data-pattern=""
      onSubmit={(e) => {
        e.preventDefault();
        if (!isReady) return;
        b.press(...edits);
        onDone();
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        onDone();
      }}
    >
      <Choice
        title={ts('pattern.how')}
        text={<b>{ts(`pattern.${how}`)}</b>}
        options={HOWS.map((h) => ({ id: h, text: ts(`pattern.${h}`) }))}
        value={how}
        onSet={(h) => {
          setHow(HOWS.find((x) => x === h) ?? 'contains');
        }}
      />
      <input
        ref={field}
        type="text"
        className={cx(styles['input'])}
        value={text}
        aria-label={ts('pattern.text', { label })}
        aria-invalid={isBad || undefined}
        aria-describedby={id}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
      <div className={cx(styles['patternFoot'])}>
        <SmallButton
          on={not}
          aria-pressed={not}
          onClick={() => {
            setNot(!not);
          }}
        >
          {ts('pattern.not')}
        </SmallButton>
        <p id={id} role="status">
          {says}
        </p>
        <Button type="submit" isDisabled={!isReady}>
          {ts(old === null ? 'pattern.add' : 'pattern.change')}
        </Button>
      </div>
    </form>
  );
}
