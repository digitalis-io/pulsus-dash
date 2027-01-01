/**
 * The values of an attribute, to be ticked: one or several. They are there at once; how many steps have each comes after,
 * and then those with the most stand first. A value that isn't among them can be typed.
 */
import type { UseQueryResult } from '@tanstack/react-query';
import { useMemo, useState, type JSX, type ReactNode } from 'react';
import type { Groups, TraceTagValues, TraceValue } from '../../../api/traces';
import { findNames, marked } from '../../../explore/prom/names';
import { usePhone } from '../../../explore/query/useNarrow';
import { count, tf } from '../../../i18n/messages.tracesFind';
import { cx } from '../../../kit/cx';
import { valueWords } from '../../../traces/query/chips';
import { takes, type Field } from '../../../traces/query/field';
import {
  areAlike,
  KINDS,
  sameValue,
  STATUSES,
  valueOf,
  type Value,
} from '../../../traces/query/value';
import browse from '../../explore/browse/browse.module.css';
import { Tray } from '../../explore/browse/Tray';
import { TrayList, type Tab, type TrayItem } from '../../explore/browse/TrayList';
import { Marked, Tick, TrayRow, Waiting } from '../../explore/browse/TrayRow';

interface Item extends TrayItem {
  readonly value: Value;
  readonly name: string;
  /** How many steps have it; null: not known yet. */
  readonly n: number | null;
  /** They are steps inside the requests, not their first ones. */
  readonly isInside: boolean;
  readonly isTyped: boolean;
}

const numberOf = ({ n, isInside }: Item): string =>
  tf(isInside ? 'values.inside' : 'row.steps', { n: count(n ?? 0) });
const keyOf = (v: TraceValue): string => `${v.type} ${v.value}`;

/** What a typed text may mean: a value of a type that the known ones have; where none fits, of any. */
function typedValues(field: Field, text: string, types: ReadonlySet<string>): readonly Value[] {
  const all = (['string', 'int', 'float', 'bool'] as const)
    .map((t) => valueOf(t, text))
    .filter((v): v is Value => v !== null && takes(field, v))
    .filter((v, _, some) => v.type !== 'float' || !some.some((o) => o.type === 'int'));
  // A whole number may be one among others.
  const fits = (v: Value) => types.has(v.type) || (v.type === 'int' && types.has('float'));
  return all.some(fits) ? all.filter(fits) : all;
}

const known = (field: Field): readonly Value[] | null =>
  'intrinsic' in field && field.intrinsic !== 'name'
    ? (field.intrinsic === 'status' ? STATUSES : KINDS).map((value) => ({ type: 'keyword', value }))
    : null;

export function ValueTray(p: {
  readonly name: string;
  readonly above: ReactNode;
  readonly field: Field;
  readonly values: UseQueryResult<TraceTagValues>;
  readonly counts: Groups | null;
  /** Of all steps of the requests, where the query is about their first ones. */
  readonly inside: Groups | null;
  readonly chosen: readonly Value[];
  readonly isNot: boolean;
  readonly onToggle: (v: Value) => void;
}): JSX.Element {
  const { field, values, counts, inside, chosen, isNot } = p;
  const h = usePhone() ? 38 : 28;
  const [words, setWords] = useState('');
  const own = useMemo(() => known(field), [field]);
  const { pinned, items, most, n } = useMemo(() => {
    const numbersOf = (g: Groups | null) =>
      new Map(
        (g?.rows ?? []).flatMap((r) => {
          const v = r.values[0] ?? null;
          return v === null ? [] : [[keyOf(v), { v, n: r.count }] as const];
        }),
      );
    const isWhole = counts?.completeness.truncated === false;
    const [numbers, within] = [numbersOf(counts), numbersOf(inside)];
    const all = new Map((own ?? values.data?.values ?? []).map((v) => [keyOf(v), v]));
    for (const [key, { v }] of [...numbers, ...within]) if (!all.has(key)) all.set(key, v);
    const item = (value: Value, isTyped = false): Item => {
      const key = keyOf(value);
      // Where some were left out, one that isn't there has an unknown number.
      const own = numbers.get(key)?.n ?? (isWhole ? 0 : null);
      const other = own === 0 ? (within.get(key)?.n ?? 0) : 0;
      return {
        key: `${isTyped ? 'typed ' : ''}${key}`,
        height: h,
        value,
        name: valueWords(value),
        n: own === null ? null : own + other,
        isInside: other > 0,
        isTyped,
      };
    };
    const isChosen = (v: Value) => chosen.some((c) => sameValue(c, v));
    const rest = [...all.values()]
      .filter((v) => !isChosen(v) && (!isNot || areAlike([...chosen, v])))
      .map((v) => item(v));
    if (counts !== null)
      rest.sort((a, b) => Number(a.isInside) - Number(b.isInside) || (b.n ?? 0) - (a.n ?? 0));
    const found = [...findNames(rest, words)];
    const text = words.trim();
    const types = new Set([...all.values()].map((v) => v.type));
    for (const typed of own !== null || text === '' ? [] : typedValues(field, text, types))
      if (!all.has(keyOf(typed)) && !isChosen(typed) && (!isNot || areAlike([...chosen, typed])))
        found.push(item(typed, true));
    return {
      pinned: chosen.map((v) => item(v)),
      items: found,
      most: Math.max(1, ...[...numbers.values()].map((x) => x.n)),
      n: all.size,
    };
  }, [own, values.data, counts, inside, chosen, isNot, words, h, field]);

  const row = (x: Item, tab: Tab): JSX.Element => {
    const isOn = chosen.some((c) => sameValue(c, x.value));
    const state = isOn ? (p.isNot ? 'not' : 'on') : x.n === 0 ? 'dim' : undefined;
    const name = x.isTyped ? tf('values.typed', { text: x.name }) : x.name;
    return (
      <TrayRow
        tab={tab}
        state={state}
        ticked={isOn}
        label={x.n === null || x.isTyped ? name : `${name}, ${numberOf(x)}`}
        bar={x.n === null || x.isTyped || x.isInside ? undefined : x.n / most}
        tip={x.isInside ? tf('values.inside.tip') : undefined}
        onPress={() => {
          p.onToggle(x.value);
        }}
      >
        <Tick state={state} />
        <span className={cx(browse['name'])} data-tip={x.name} data-tip-cut="">
          <Marked pieces={marked(name, x.isTyped ? '' : words)} />
        </span>
        {!x.isTyped && (
          <span className={cx(browse['number'])}>
            {x.n === null ? '' : x.isInside ? tf('values.inside', { n: count(x.n) }) : count(x.n)}
          </span>
        )}
      </TrayRow>
    );
  };
  const isReading = own === null && values.isPending && counts === null;
  const isFailed = own === null && values.isError && counts === null;
  return (
    <Tray
      kind="value"
      title={<span>{tf('values.of', { field: p.name })}</span>}
      name={p.name}
      count={isReading || isFailed ? null : count(n)}
      search={{
        value: words,
        onChange: setWords,
        label: tf('values.find'),
        placeholder: tf('values.find'),
        isDisabled: false,
        onEnter: () => {
          const [x] = items;
          if (x !== undefined) p.onToggle(x.value);
        },
      }}
      above={p.above}
    >
      <TrayList
        id="value"
        label={p.name}
        pinned={pinned}
        items={items}
        row={row}
        onKey={() => false}
        about={words}
        empty={
          isReading ? (
            <Waiting />
          ) : (
            <p className={cx(browse['state'])}>
              {tf(isFailed ? 'values.failed' : words === '' ? 'values.none' : 'values.noMatch')}
            </p>
          )
        }
      />
      {values.data?.completeness.truncated === true && (
        <p className={cx(browse['note'])}>
          {tf('values.cut', { n: count(values.data.values.length) })}
        </p>
      )}
    </Tray>
  );
}
