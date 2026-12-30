/**
 * The functions of the query in the order they work (T09 §4.9), a row each: its real name, its values as fields, and
 * buttons to move it and to take it out. What nobody has a name for stands as written by hand.
 */
import { useLayoutEffect, useRef, type JSX, type ReactNode } from 'react';
import type { FnArg, PromEdit } from '../../../editor/lang/promql/edit';
import { functionOf } from '../../../editor/lang/promql/functions';
import { isNumber, type PromNode, type Step } from '../../../editor/lang/promql/read';
import { unquote } from '../../../editor/lang/strings';
import { isAuto } from '../../../explore/prom/asked';
import { takenOut, type Row } from '../../../explore/prom/view';
import { tq, whyNot } from '../../../i18n/messages.promPage';
import { ts } from '../../../i18n/messages.promSteps';
import { cx } from '../../../kit/cx';
import { useTimeZone } from '../../../state/timeZone';
import browse from '../browse/browse.module.css';
import { SmallButton } from '../browse/TrayRow';
import type { Browsing } from './browsing';
import { Choice, LabelsChoice, Opens, Typed } from './fields/fields';
import { LimitList } from './fields/LimitList';
import { Pairs } from './fields/Pairs';
import { JoinForm, RelabelForm } from './fields/RelabelForms';
import * as time from './fields/time';
import styles from './PromPage.module.css';

export interface AppliedStepsProps {
  readonly b: Browsing;
  readonly rows: readonly Row[];
  /** The server draws a bare counter as its rate: what turns that off; null when it doesn't. */
  readonly onServerRate: (() => void) | null;
  /** Goes to the text. */
  readonly onEdit: () => void;
}

/** Steps listed: a query with more is read as text. */
const MOST_ROWS = 40;

/** The labels to group by were chosen, whoever put the step there. */
const isGrouped = (s: Step): boolean =>
  s.node.kind === 'aggregate' && s.node.grouping?.names.some((l) => l !== 'le') === true;

const nameOf = (row: Row): string =>
  row.fn === 'time_since' || row.isWhole ? functionOf(row.fn ?? 'sum').name : row.step.fn;

/** The same for the step and for its copies, the last first: the numbers of those before it stay. */
const each = (row: Row, make: (step: number) => PromEdit): readonly PromEdit[] =>
  [...row.twins, row.step.index].toSorted((a, b) => b - a).map(make);

export function AppliedSteps(p: AppliedStepsProps): JSX.Element | null {
  const { b } = p;
  const rows = p.rows.slice(0, MOST_ROWS);
  const more = p.rows.length - rows.length;
  const list = useRef<HTMLUListElement>(null);
  /** Where the focus goes once a row that had it has moved, or is gone. */
  const wants = useRef<Wants | null>(null);
  const { text } = b.reading;
  useLayoutEffect(() => {
    const w = wants.current;
    const ul = list.current;
    if (w === null || w.text === text || ul === null) return;
    wants.current = null;
    const now = document.activeElement;
    if (now !== null && now !== document.body && !ul.contains(now)) return;
    const all = [...ul.querySelectorAll<HTMLElement>('[data-row]')];
    const row =
      w.by === null
        ? all[Math.min(w.at, all.length - 1)]
        : all.find((x) => x.dataset['row'] === w.key);
    const button = row?.querySelector<HTMLElement>(`[data-by="${String(w.by ?? 'out')}"]`);
    (button?.ariaDisabled === 'true'
      ? row?.querySelector<HTMLElement>('[data-by="out"]')
      : button
    )?.focus();
  }, [text]);
  const named = new Map<string, number>();
  const keys = rows.map((row) => {
    const name = row.fn ?? row.step.fn;
    const nth = named.get(name) ?? 0;
    named.set(name, nth + 1);
    return `${name} ${String(nth)}`;
  });
  if (rows.length === 0 && p.onServerRate === null) return null;
  return (
    <ul
      ref={list}
      className={cx(browse['pinned'], styles['steps'])}
      aria-label={tq('step.list')}
      data-steps=""
    >
      {p.onServerRate !== null && (
        <li className={cx(styles['step'])}>
          <div className={cx(styles['given'])}>
            <code>rate</code>
            <small>{tq('step.server')}</small>
          </div>
          <div className={cx(styles['stepTools'])}>
            <SmallButton
              icon="x"
              aria-label={tq('step.remove', { name: 'rate' })}
              onClick={p.onServerRate}
            />
          </div>
        </li>
      )}
      {rows.map((row, i) => {
        const mine = row.sides.join(' ');
        const isNew = mine !== '' && mine !== rows[i - 1]?.sides.join(' ');
        const last = row.sides.at(-1);
        return (
          <StepRow
            key={keys[i]}
            id={keys[i] ?? ''}
            onGo={(by) => {
              wants.current = { key: keys[i] ?? '', at: i, by, text };
            }}
            b={b}
            row={row}
            rows={rows}
            side={isNew && last !== undefined ? last : null}
            onEdit={p.onEdit}
          />
        );
      })}
      {more > 0 && (
        <li className={cx(styles['step'])}>
          <div className={cx(styles['given'])}>
            <small>{tq('step.more', { n: more })}</small>
          </div>
          <div className={cx(styles['stepTools'])}>
            <SmallButton onClick={p.onEdit}>{tq('step.edit')}</SmallButton>
          </div>
        </li>
      )}
    </ul>
  );
}

interface Wants {
  readonly key: string;
  readonly at: number;
  /** null: it was taken out. */
  readonly by: 1 | -1 | null;
  /** Before the press. */
  readonly text: string;
}

function StepRow(p: {
  /** The same wherever it stands. */
  readonly id: string;
  /** A press that takes the row from its place. */
  readonly onGo: (by: 1 | -1 | null) => void;
  readonly b: Browsing;
  readonly row: Row;
  readonly rows: readonly Row[];
  readonly side: 'left' | 'right' | null;
  readonly onEdit: () => void;
}): JSX.Element {
  const { b, row, rows } = p;
  const { step } = row;
  const name = nameOf(row);
  const isHand = step.byHand || step.node.kind === 'hand';
  const move = (by: 1 | -1) => each(row, (at) => ({ do: 'move', step: at, by }));
  /** Whether it can be moved, or why not; nothing when there is nowhere to go. */
  const movable = (by: 1 | -1): { readonly no: string | null } => {
    if (row.isWhole || isHand || step.what !== 'piece') return { no: '' };
    const next = rows.find((x) => x.step.index === step.index + by);
    const done = b.may(`move ${String(step.index)} ${String(by)}`, ...move(by));
    // A row that stands for several steps lets none in between them.
    const isStuck = next?.isWhole === true || (next === undefined && done?.ok === true);
    if (isStuck) return { no: ts('stuck') };
    if (done?.ok !== false) return { no: null };
    return { no: done.reason === 'same' ? '' : whyNot(done.reason) };
  };
  const ways = ([-1, 1] as const).map((by) => ({ by, ...movable(by) }));
  const moves = ways.some((w) => w.no === null);
  const go = (by: 1 | -1) => {
    if (!ways.some((w) => w.by === by && w.no === null)) return;
    p.onGo(by);
    b.press(...move(by));
  };
  return (
    // Its fields and buttons take the keys; those for the order work from any of them.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <li
      className={cx(styles['step'])}
      data-hand={isHand ? '' : undefined}
      data-step={row.fn ?? step.fn}
      data-row={p.id}
      onKeyDown={(e) => {
        if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        e.preventDefault();
        go(e.key === 'ArrowUp' ? -1 : 1);
      }}
    >
      <div className={cx(styles['given'])}>
        {p.side !== null && <small>{tq(p.side === 'left' ? 'labels.left' : 'labels.right')}</small>}
        {step.node.kind === 'hand' ? (
          <span>{tq('step.hand')}</span>
        ) : (
          <>
            <code>{name}</code>
            {!isHand && <Fields b={b} row={row} name={name} />}
            {isAuto(step, b.auto) && !isGrouped(step) && <small>{tq('step.auto')}</small>}
          </>
        )}
      </div>
      <div className={cx(styles['stepTools'])}>
        {isHand && <SmallButton onClick={p.onEdit}>{tq('step.edit')}</SmallButton>}
        {moves &&
          ways.map(({ by, no }) => (
            <SmallButton
              key={by}
              icon={by === 1 ? 'chevron-down' : 'chevron-up'}
              aria-label={ts(by === 1 ? 'later_' : 'earlier', { fn: name })}
              aria-disabled={no !== null}
              data-by={by}
              {...(no === null ? {} : { 'data-tip': no })}
              onClick={() => {
                go(by);
              }}
            />
          ))}
        {step.node.kind !== 'hand' && (
          <SmallButton
            icon="x"
            aria-label={tq('step.remove', { name })}
            data-by="out"
            onClick={() => {
              p.onGo(null);
              b.press(...takenOut(b.reading, row));
            }}
          />
        )}
      </div>
    </li>
  );
}

const UNITS = ['second', 'minute', 'hour'] as const;

/** Whether a number stands in a place that a field may write. */
const isPlain = (n: PromNode): boolean => n.kind === 'number' && !/^["'`]/.test(n.text);

interface FieldsProps {
  readonly b: Browsing;
  readonly row: Row;
  readonly name: string;
}

/** What a step was given, as fields. */
function Fields({ b, row, name }: FieldsProps): JSX.Element | null {
  const { step } = row;
  const { node: n } = step;
  const { text } = b.reading;
  const zone = useTimeZone();
  const at = (x: { readonly from: number; readonly to: number }) => text.slice(x.from, x.to);
  const set = (arg: FnArg) => {
    b.press(...each(row, (i) => ({ do: 'set', step: i, arg })));
  };
  const muted = (word: string, value: string): ReactNode => (
    <>
      {word} <b>{value}</b>
    </>
  );
  const number = (label: string, x: PromNode, all: readonly PromNode[]) =>
    isPlain(x) ? (
      <Typed
        key={label}
        label={label}
        value={at(x)}
        check={time.badNumber}
        onSet={(v) => {
          set({ numbers: all.map((y) => (y === x ? v : at(y))) });
        }}
      />
    ) : (
      <b key={label}>{at(x)}</b>
    );

  if (n.kind === 'selector') {
    const span = step.what === 'offset' ? n.offset : n.at;
    const value = span === null ? '' : at(span).replace(/^(?:offset|@)\s*/i, '');
    if (step.what === 'offset') {
      const isBack = !value.startsWith('-');
      const words = isBack ? value : value.slice(1);
      return (
        <>
          <Choice
            label={ts('name.shift', { fn: name, value })}
            title={ts('name.shift', { fn: name, value })}
            text={muted('', words)}
            options={time.shifts}
            value={value}
            onSet={(window) => {
              set({ window });
            }}
            own={{
              value: '',
              placeholder: ts('own.time'),
              check: time.badTime,
              onSet: (window) => {
                set({ window });
              },
            }}
          />
          <small>{ts(row.fn === 'change' ? 'agoPercent' : isBack ? 'ago' : 'later')}</small>
        </>
      );
    }
    const isEdge = /^(end|start)\s*\(/.exec(value)?.[1];
    const words =
      isEdge === undefined
        ? time.momentWords(value, zone)
        : ts(isEdge === 'end' ? 'at.end' : 'at.start');
    return (
      <Choice
        label={ts('name.at', { value: words })}
        title={ts('name.at', { value: words })}
        text={muted('', words)}
        options={[
          { id: 'end', text: ts('at.end') },
          { id: 'start', text: ts('at.start') },
        ]}
        value={isEdge ?? ''}
        onSet={(id) => {
          set({ text: id });
        }}
        own={{
          value: isEdge === undefined ? words : '',
          placeholder: ts('own.moment'),
          check: (v) => (time.momentOf(v, zone) === null ? ts('own.bad.moment') : null),
          onSet: (v) => {
            set({ text: time.momentOf(v, zone) ?? 'end' });
          },
        }}
      />
    );
  }

  switch (n.kind) {
    case 'range': {
      const window = at(n.window);
      const others = n.args.filter((a) => a !== n.of);
      const isCounter = row.fn !== null && functionOf(row.fn).group === 'counters';
      const [first] = others;
      const every = n.sub === null ? null : n.sub.step === null ? '' : at(n.sub.step);
      return (
        <>
          {row.fn !== 'predict_linear' &&
            others.map((x) => number(ts('name.number', { fn: name }), x, others))}
          {row.fn === 'predict_linear' && first !== undefined && isPlain(first) && (
            <Choice
              label={ts('name.ahead', { fn: name, value: time.timeOf(at(first)) })}
              title={ts('name.ahead', { fn: name, value: time.timeOf(at(first)) })}
              text={muted(ts('in'), time.timeOf(at(first)))}
              options={time.aheads}
              value={time.timeOf(at(first))}
              onSet={(v) => {
                set({ numbers: [time.secondsOf(v)] });
              }}
              own={{
                value: '',
                placeholder: ts('own.time'),
                check: (v) => (/^\$/.test(v) ? ts('own.bad.time') : time.badTime(v)),
                onSet: (v) => {
                  set({ numbers: [time.secondsOf(v)] });
                },
              }}
            />
          )}
          <Choice
            label={ts('name.window', { fn: name, value: time.timeWords(window) })}
            title={ts('name.window', { fn: name, value: time.timeWords(window) })}
            text={muted(ts('over'), time.timeWords(window))}
            options={time.windows(isCounter)}
            value={time.isAuto(window) ? '$__rate_interval' : window}
            onSet={(v) => {
              set({ window: v });
            }}
            own={{
              value: '',
              placeholder: ts('own.time'),
              check: time.badTime,
              onSet: (v) => {
                set({ window: v });
              },
            }}
          />
          {row.unit !== undefined && (
            <Choice
              label={ts('name.unit', { fn: name, value: ts(`unit.${row.unit}`) })}
              title={ts('name.unit', { fn: name, value: ts(`unit.${row.unit}`) })}
              text={ts(`unit.${row.unit}`)}
              options={UNITS.map((id) => ({ id, text: ts(`unit.${id}`) }))}
              value={row.unit}
              onSet={(id) => {
                const unit = UNITS.find((u) => u === id);
                if (unit !== undefined) set({ unit });
              }}
            />
          )}
          {every !== null && (
            <Choice
              label={ts('name.step', {
                fn: name,
                value: every === '' ? ts('every_auto') : time.timeWords(every),
              })}
              title={ts('name.step', { fn: name, value: time.timeWords(every) })}
              text={muted(ts('every'), every === '' ? ts('auto') : time.timeWords(every))}
              options={time.steps}
              value={every}
              onSet={(v) => {
                set({ step: v });
              }}
              own={{
                value: '',
                placeholder: ts('own.time'),
                check: time.badTime,
                onSet: (v) => {
                  set({ step: v });
                },
              }}
            />
          )}
        </>
      );
    }
    case 'aggregate': {
      const isPick = row.fn !== null && functionOf(row.fn).fields.includes('each');
      const how = n.grouping?.how ?? 'by';
      const names = (n.grouping?.names ?? []).filter((l) => l !== 'le');
      const word = isPick ? ts('each') : ts(how);
      const none = ts(isPick ? 'ofAll' : how === 'without' ? 'none' : 'all');
      const value = names.length === 0 ? none : `${word} ${names.join(', ')}`;
      const { param } = n;
      return (
        <>
          {param !== null &&
            (n.fn === 'count_values' ? (
              <>
                <small>{ts('as')}</small>
                <Typed
                  label={ts('name.text', { fn: name })}
                  value={unquote(at(param)) ?? ''}
                  check={time.badLabel}
                  onSet={(v) => {
                    set({ text: v });
                  }}
                />
              </>
            ) : (
              number(ts('name.number', { fn: name }), param, [param])
            ))}
          <LabelsChoice
            label={ts('name.labels', { fn: name, value })}
            title={ts('name.labels', { fn: name, value })}
            text={names.length === 0 ? muted('', none) : muted(word, names.join(', '))}
            labels={b.labels.filter((l) => {
              if (names.includes(l)) return true;
              const with_: FnArg = { labels: [...names, l], ...(isPick ? {} : { how }) };
              const done = b.may(
                `by ${String(step.index)} ${how} ${l}`,
                ...each(row, (i) => ({ do: 'set', step: i, arg: with_ })),
              );
              return done?.ok !== false;
            })}
            ticked={names}
            how={isPick ? null : how}
            onHow={(to) => {
              set({ how: to, labels: names });
            }}
            onSet={(labels) => {
              set({ labels, ...(isPick ? {} : { how }) });
            }}
          />
        </>
      );
    }
    case 'call': {
      if (row.fn === 'label_replace' || row.fn === 'label_join') {
        const Form = row.fn === 'label_replace' ? RelabelForm : JoinForm;
        const [to = '', , ...names] = n.args.slice(1).map((a) => unquote(at(a)) ?? '');
        const from = row.fn === 'label_replace' ? names.slice(0, 1) : names;
        const value = ts('joined', { to, from: from.join(', ') });
        return (
          <Opens
            label={ts('name.form', { fn: name, value })}
            title={name}
            text={
              <>
                <b>{to}</b> {ts('from')} <b>{from.join(', ')}</b>
              </>
            }
          >
            {(close) => (
              <Form
                b={b}
                args={n.args.slice(1).map(at)}
                onDone={(arg) => {
                  set(arg);
                  close();
                }}
              />
            )}
          </Opens>
        );
      }
      const numbers = n.args.filter((a) => isNumber(a) && !/^["'`]/.test(at(a)));
      if (row.fn === 'round' && numbers.length === 0)
        return (
          <Typed
            label={ts('name.number', { fn: name })}
            value=""
            placeholder="1"
            check={time.badNumber}
            onSet={(v) => {
              set({ numbers: [v] });
            }}
          />
        );
      return (
        <>
          {numbers.map((x, i) =>
            number(
              numbers.length === 1
                ? ts('name.number', { fn: name })
                : ts(i === 0 ? 'name.low' : 'name.high', { fn: name }),
              x,
              numbers,
            ),
          )}
        </>
      );
    }
    case 'binary': {
      if (row.fn === 'time_since') return null;
      if (row.fn === 'histogram_average') return null;
      if (row.fn === 'histogram_share')
        return (
          <Opens
            label={ts('name.limit', { value: row.limit ?? '' })}
            title={ts('limit.title')}
            text={muted(ts('under'), row.limit ?? '')}
          >
            {(close) => (
              <LimitList
                b={b}
                value={row.limit ?? null}
                onDone={(limit) => {
                  b.press({ do: 'add', fn: 'histogram_share', arg: { text: limit } });
                  close();
                }}
              />
            )}
          </Opens>
        );
      if (!isNumber(n.left) && !isNumber(n.right)) return <Pairs b={b} row={row} />;
      const x = isNumber(n.right) ? n.right : n.left;
      const isLimit = row.fn !== null && functionOf(row.fn).fields.includes('bool');
      const how = ts(n.bool === null ? 'only' : 'bool');
      return (
        <>
          {number(ts('name.number', { fn: name }), x, [x])}
          {isLimit && (
            <Choice
              label={ts('name.bool', { fn: name, value: how })}
              title={ts('name.bool', { fn: name, value: how })}
              text={how}
              options={[
                { id: 'only', text: ts('only') },
                { id: 'bool', text: ts('bool') },
              ]}
              value={n.bool === null ? 'only' : 'bool'}
              onSet={(id) => {
                set({ bool: id === 'bool' });
              }}
            />
          )}
        </>
      );
    }
    default:
      return null;
  }
}
