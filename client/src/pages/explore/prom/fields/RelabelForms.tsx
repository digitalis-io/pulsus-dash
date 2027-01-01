/** The forms for a label made of a part of another, or of several (T09 §4.9), with what they give for a value of the metric. */
import { useId, useState, type JSX, type ReactNode } from 'react';
import type { FnArg } from '../../../../editor/lang/promql/edit';
import { unquote } from '../../../../editor/lang/strings';
import { matchersOf } from '../../../../explore/prom/asked';
import {
  isNoPattern,
  partOf,
  PARTS,
  relabelled,
  type PartId,
} from '../../../../explore/prom/parts';
import { useFacets } from '../../../../explore/prom/reads';
import { ts } from '../../../../i18n/messages.promSteps';
import { Button } from '../../../../kit/Button';
import { cx } from '../../../../kit/cx';
import type { Browsing } from '../browsing';
import { Choice, LabelTicks } from './fields';
import styles from './fields.module.css';
import { badLabel } from './time';

export interface FormProps {
  readonly b: Browsing;
  /** The texts that stand there, in their quotes; none for a new one. */
  readonly args?: readonly string[];
  readonly onDone: (arg: FnArg) => void;
}

const textsOf = (args: readonly string[] | undefined) => (args ?? []).map((a) => unquote(a) ?? '');

function Line(p: { readonly name: string; readonly children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className={cx(styles['line'])}>
      <label htmlFor={id}>{p.name}</label>
      {p.children(id)}
    </div>
  );
}

function Text(p: {
  readonly name: string;
  readonly value: string;
  readonly onSet: (v: string) => void;
  readonly bad?: string | null;
}): JSX.Element {
  return (
    <Line name={p.name}>
      {(id) => (
        <input
          id={id}
          type="text"
          className={cx(styles['input'])}
          value={p.value}
          aria-invalid={p.bad != null || undefined}
          data-tip={p.bad ?? undefined}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            p.onSet(e.target.value);
          }}
        />
      )}
    </Line>
  );
}

/** Some values of a label of the metric. */
function useValues(b: Browsing, label: string): readonly string[] {
  const [s] = b.reading.selectors;
  const [read] = useFacets(
    b.scope,
    s?.metric == null || label === ''
      ? []
      : [{ metric: s.metric, matchers: matchersOf(s), label, limit: 3 }],
  );
  return (read?.data?.values?.items ?? []).map((i) => i.value);
}

function Submit(p: { readonly isReady: boolean; readonly isNew: boolean }): JSX.Element {
  return (
    <div className={cx(styles['foot'])}>
      <Button type="submit" variant="primary" isDisabled={!p.isReady}>
        {ts(p.isNew ? 'second.add' : 'done')}
      </Button>
    </div>
  );
}

export function RelabelForm({ b, args, onDone }: FormProps): JSX.Element {
  const [oldTo = '', oldWith = '$1', oldFrom, oldPattern = '(.*)'] = textsOf(args);
  const [chosen, setFrom] = useState(oldFrom ?? null);
  // The labels may still be read when it opens.
  const from = chosen ?? b.labels[0] ?? '';
  const [part, setPart] = useState<PartId>(partOf(oldPattern, oldWith));
  const [pattern, setPattern] = useState(oldPattern);
  const [write, setWrite] = useState(oldWith);
  const [to, setTo] = useState(oldTo);
  const values = useValues(b, from);
  const examples = values.map((v) => [v, relabelled(v, pattern, write)] as const);
  const [value, given] = examples.find(([, g]) => typeof g === 'string') ?? examples[0] ?? [];
  const isBad = isNoPattern(pattern);
  const isReady = from !== '' && badLabel(to) === null && !isBad;
  return (
    <form
      className={cx(styles['form'])}
      onSubmit={(e) => {
        e.preventDefault();
        if (isReady) onDone({ replace: { from, pattern, to, with: write } });
      }}
    >
      <div className={cx(styles['line'])}>
        <span>{ts('relabel.from')}</span>
        <Choice
          title={ts('relabel.from')}
          text={<b>{from}</b>}
          options={b.labels.map((l) => ({ id: l, text: l }))}
          value={from}
          onSet={setFrom}
          // Without a metric these are some of all there are.
          {...(b.named.length === 0
            ? { own: { value: '', placeholder: '', check: badLabel, onSet: setFrom } }
            : {})}
        />
      </div>
      <div className={cx(styles['line'])}>
        <span>{ts('relabel.part')}</span>
        <Choice
          title={ts('relabel.part')}
          text={<b>{ts(part)}</b>}
          options={[...PARTS.map(([id]) => id), 'part.own' as const].map((id) => ({
            id,
            text: ts(id),
          }))}
          value={part}
          onSet={(id) => {
            const known = PARTS.find(([x]) => x === id);
            setPart(known?.[0] ?? 'part.own');
            if (known !== undefined) {
              setPattern(known[1]);
              setWrite('$1');
            }
          }}
        />
      </div>
      {part === 'part.own' && (
        <>
          <Text
            name={ts('relabel.own')}
            value={pattern}
            onSet={setPattern}
            bad={isBad ? ts('pattern.bad') : null}
          />
          <Text name={ts('relabel.with')} value={write} onSet={setWrite} />
        </>
      )}
      <Text
        name={ts('relabel.to')}
        value={to}
        onSet={setTo}
        bad={to === '' ? null : badLabel(to)}
      />
      <div className={cx(styles['words'])} role="status">
        {value !== undefined && !isBad && (
          <small>
            {given === undefined
              ? ts('relabel.unread')
              : given === null
                ? ts('relabel.misses', { from: value })
                : ts('relabel.example', { from: value, to: given === '' ? '""' : given })}
          </small>
        )}
        {to !== oldTo && b.labels.includes(to) && (
          <small>{ts('relabel.over', { label: to })}</small>
        )}
      </div>
      <Submit isReady={isReady} isNew={args === undefined} />
    </form>
  );
}

export function JoinForm({ b, args, onDone }: FormProps): JSX.Element {
  const [oldTo = '', oldSeparator = '-', ...oldFrom] = textsOf(args);
  const [from, setFrom] = useState<readonly string[]>(oldFrom);
  const [separator, setSeparator] = useState(oldSeparator);
  const [to, setTo] = useState(oldTo);
  const isReady = from.length > 0 && badLabel(to) === null;
  return (
    <form
      className={cx(styles['form'])}
      onSubmit={(e) => {
        e.preventDefault();
        if (isReady) onDone({ join: { from, separator, to } });
      }}
    >
      <span className={cx(styles['title'])}>{ts('join.labels')}</span>
      <LabelTicks
        title={ts('join.labels')}
        labels={b.labels}
        ticked={from}
        onSet={setFrom}
        every={b.named.length === 0 ? b.scope : null}
      />
      {from.length > 0 && (
        <p className={cx(styles['words'])}>
          <small>{from.join(` ${separator} `)}</small>
        </p>
      )}
      <Text name={ts('join.separator')} value={separator} onSet={setSeparator} />
      <Text
        name={ts('relabel.to')}
        value={to}
        onSet={setTo}
        bad={to === '' ? null : badLabel(to)}
      />
      <div className={cx(styles['words'])} role="status">
        {to !== oldTo && b.labels.includes(to) && (
          <small>{ts('relabel.over', { label: to })}</small>
        )}
      </div>
      <Submit isReady={isReady} isNew={args === undefined} />
    </form>
  );
}
