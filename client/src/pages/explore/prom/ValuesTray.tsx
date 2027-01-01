/**
 * The values (T09 §4.9): of the label in hand, those ticked on top, each with its series; without one the first of each
 * label. Typing finds any value, however many there are.
 */
import { useEffect, useMemo, useState, type JSX } from 'react';
import type { ListCount, ListedValue } from '../../../api/lists';
import type { FacetValues } from '../../../api/promBrowse';
import type { Refusal } from '../../../editor/lang/promql/edit';
import type { Matcher } from '../../../editor/lang/promql/read';
import { useRested } from '../../../explore/lists/rest';
import { useList } from '../../../explore/lists/useList';
import { useLooked } from '../../../explore/lists/useLooked';
import { useNumbers } from '../../../explore/lists/useNumbers';
import { filtersOf, matchersOf } from '../../../explore/prom/asked';
import { carried } from '../../../explore/prom/carry';
import { GROUP_VALUES, type LabelNumbers } from '../../../explore/prom/lists';
import { marked } from '../../../explore/prom/names';
import { count, tq, whyNot } from '../../../i18n/messages.promPage';
import { ts } from '../../../i18n/messages.promSteps';
import { tw } from '../../../i18n/messages.queryFrame';
import { cx } from '../../../kit/cx';
import styles from '../browse/browse.module.css';
import { ListCard, Note, type CardItem, type CardView, type Way } from '../browse/ListCard';
import { countWords, plainView } from '../browse/listWords';
import { ValueRow } from '../browse/rows';
import type { Tab } from '../browse/TrayList';
import { SmallButton } from '../browse/TrayRow';
import { atOf, hasMetric, type Browsing } from './browsing';
import { chosenValues } from './chosen';
import { PatternForm } from './fields/PatternForm';

interface Value {
  readonly label: string;
  readonly value: string;
  /** Series, or metrics before there is one; null: not known. */
  readonly n: number | null;
  readonly isAtLeast?: boolean;
  /** Nobody has looked it up in this time range. */
  readonly isUnsure?: boolean;
  /** It stood there before, and those of the metric are being read. */
  readonly kept?: boolean;
}
interface Row {
  readonly v: Value;
  readonly state?: 'on' | 'not' | undefined;
  readonly bar?: number | undefined;
}
type Item = CardItem<Row>;

export interface ValuesTrayProps {
  readonly b: Browsing;
  readonly own: string;
  readonly onOwn: (words: string) => void;
  /** The label in hand. */
  readonly hand: string | null;
  /** With null the values of every label. */
  readonly onHand: (label: string | null) => void;
  /** The form for a pattern of the label in hand. */
  readonly isPatternOpen: boolean;
  readonly onPatternOpen: (open: boolean) => void;
  /** The labels in their order, for the values of each. */
  readonly labels: readonly LabelNumbers[] | null;
  /** The metric has the label in hand; true without a metric. */
  readonly has: boolean;
  /** The values of the label in hand on the metric, those with the words when there are some; null while they are read. */
  readonly values: FacetValues | null;
  /** Without a label in hand, the first values of the labels on the metric. */
  readonly ofMetric: ReadonlyMap<string, FacetValues>;
  /** Before there is a metric: some values of labels, without their numbers, and how many there are. */
  readonly examples: ReadonlyMap<string, readonly ListedValue[]>;
  readonly numbers: ReadonlyMap<string, ListCount | null>;
  readonly onSight: (labels: readonly string[]) => void;
  readonly partly: boolean;
  readonly failed: boolean;
  /** Without a label in hand: those of some labels couldn't be read. */
  readonly failedGroups: boolean;
  readonly onRetry: () => void;
  /** Labels with very many values: a search through all labels doesn't look in them. */
  readonly great: readonly string[];
  /** Takes such a label in hand, with what is looked for. */
  readonly onLook: (label: string, words: string) => void;
  /** To the query's text. */
  readonly onText: () => void;
}

/** So many of a metric's values are listed; any other is found by typing. */
export const MOST_VALUES = 200;
/** Those with the words, first those that begin with them, as the source gives them. */
const pickValues = (rows: readonly ListedValue[], words: string): readonly ListedValue[] => {
  const low = words.toLowerCase();
  const at = rows.map((x) => [x, x.value.toLowerCase().indexOf(low)] as const);
  return [...at.filter(([, i]) => i === 0), ...at.filter(([, i]) => i > 0)].map(([x]) => x);
};

/** A bar for each of the values as long as its number, but none when they are all about the same. */
function barsOf(ns: readonly (number | null)[]): (n: number | null) => number | undefined {
  const known = ns.filter((n) => n !== null);
  const most = Math.max(0, ...known);
  if (known.length < 2 || Math.min(...known) > 0.9 * most) return () => undefined;
  return (n) => (n === null ? undefined : n / most);
}

export function ValuesTray(p: ValuesTrayProps): JSX.Element {
  const { b, own, hand, labels, values, examples, numbers, ofMetric, onSight, failedGroups } = p;
  // A search over everything looks in every label.
  const label = b.all === '' ? hand : null;
  const words = (b.all === '' ? own : b.all).trim();
  const isMetric = b.named.length > 0;
  const rested = useRested(words, words === '');
  const filters = useMemo(() => filtersOf(b.selectors), [b.selectors]);

  // Any value there is: with a metric in hand the server finds it among its series.
  const [first] = b.rested;
  const matchers = useMemo(() => {
    const own = matchersOf(first);
    return first?.metric == null
      ? own
      : [{ label: '__name__', op: '=' as const, value: first.metric }, ...own];
  }, [first]);
  const { filters: ofPage } = b.scope;
  // Without a metric: the values of the label in hand, counted by the metrics that have them.
  const isListed = label !== null && !isMetric;
  const ask = useMemo(
    () => ({ kind: 'values' as const, of: label ?? '', matchers, filters: ofPage }),
    [label, matchers, ofPage],
  );
  const look = useLooked(b.scope, ask, { words, enabled: isListed, pick: pickValues });
  const [inSight, setInSight] = useState<readonly string[]>([]);
  const counts = useNumbers(b.scope, ask, isListed ? inSight : []).of;
  // In all labels, a step at a time: of a metric the server looks among its series.
  const anywhere = useMemo(
    () => ({ kind: 'values' as const, matchers, filters: ofPage }),
    [matchers, ofPage],
  );
  const isAnywhere = words !== '' && label === null;
  const found = useList(b.scope, anywhere, { find: rested, enabled: isAnywhere && rested !== '' });

  // As the labels: what stood there stays while it is read anew, so that no row goes from under a press.
  const about = b.named.join(' ');
  const [stood] = useState(() => new Map<string, { about: string; got: readonly Value[] }>());

  const { retry: again, more: further } = found;
  const { onHand } = p;
  const items = useMemo((): readonly Item[] => {
    const stateOf = (l: string, v: string): Row['state'] => {
      const f = filters.get(l);
      return f?.is.includes(v) === true ? 'on' : f?.not.includes(v) === true ? 'not' : undefined;
    };
    const item = (v: Value, bar?: number): Item => ({
      ...{ key: `${v.label}=${v.value}`, is: 'row', group: v.label },
      row: { v, bar, state: stateOf(v.label, v.value) },
    });
    const numberOf = (value: string) => {
      const c = counts.get(value) ?? null;
      return { n: c?.n ?? null, isAtLeast: c?.is === 'at_least' };
    };
    /** The values that stood there; their numbers only when they were of the same metrics. */
    const stay = (l: string): readonly Value[] => {
      const was = stood.get(l);
      if (was === undefined) return [];
      return was.got.map((v) => ({ ...v, n: was.about === about ? v.n : null, kept: true }));
    };
    const note = (key: string, text: string): Item => ({ key, is: 'note', text });

    if (isAnywhere) {
      const { rows, state } = found;
      if (words !== rested || (state === 'reading' && rows.length === 0))
        return [{ key: ' waits', is: 'waits', rows: 5 }];
      const list: Item[] = rows.map((v) => item({ label: v.label ?? '', value: v.value, n: null }));
      if (state === 'failed' && rows.length > 0) {
        // What was found stays; only the step that failed is asked for again.
        list.push(note(' note', tq('values.failed')));
        list.push({ key: ' again', is: 'button', text: tq('retry'), onPress: again });
      } else if (state === 'slow') list.push(note(' note', tq('values.slow')));
      else if (state === 'some' || (state === 'all' && !found.isHere)) {
        list.push(note(' note', tq('values.looked')));
        if (found.hasMore)
          list.push({
            ...{ key: ' further', is: 'button' },
            ...{ text: tq('values.further'), onPress: further },
          });
      }
      return list;
    }
    if (label === null) {
      const list: Item[] = [];
      for (const l of labels ?? []) {
        const some = examples.get(l.name);
        const facet = ofMetric.get(l.name);
        const got: readonly Value[] | null = isMetric
          ? (facet?.items.map((v) => ({ label: l.name, value: v.value, n: v.series })) ?? null)
          : (some?.map((v) => ({ label: l.name, value: v.value, n: null })) ?? null);
        const open = () => {
          onHand(l.name);
        };
        const group = l.name;
        list.push({ key: ` ${group}`, group, is: 'heading', text: group, onPress: open });
        if (got === null) {
          if (failedGroups) continue;
          const was = stay(l.name);
          if (was.length > 0) {
            list.push(...was.slice(0, GROUP_VALUES).map((v) => item(v)));
            continue;
          }
          list.push({ key: ` waits ${group}`, group, is: 'waits', rows: 2 });
          continue;
        }
        for (const v of got.slice(0, GROUP_VALUES)) list.push(item(v));
        const number = isMetric
          ? { n: facet?.distinct ?? 0, is: 'exact' as const }
          : numbers.get(l.name);
        const left = (number?.n ?? 0) - Math.min(got.length, GROUP_VALUES);
        if (number != null && left > 0)
          list.push({
            ...{ key: ` more ${group}`, group, is: 'button', onPress: open },
            text: tq('values.more', { n: countWords({ n: left, is: number.is }) }),
          });
      }
      return list;
    }
    // One label.
    const isLoading = isMetric
      ? values === null
      : look.state === 'reading' && look.base.rows.length === 0;
    const got: readonly Value[] = isLoading
      ? p.failed
        ? []
        : stay(label)
      : isMetric
        ? (values?.items ?? []).map((v) => ({ label, value: v.value, n: v.series }))
        : look.rows.map((v) => ({
            ...{ label, value: v.value, isUnsure: !v.checked },
            ...numberOf(v.value),
          }));
    const has = (v: string) => v.toLowerCase().includes(words.toLowerCase());
    const listed = got.filter((v) => has(v.value));
    const bar = isMetric ? barsOf(listed.map((v) => v.n)) : () => undefined;
    const list = listed.filter((v) => v.isUnsure !== true).map((v) => item(v, bar(v.n)));
    const unsure = listed.filter((v) => v.isUnsure === true);
    if (unsure.length > 0) list.push(note(' unsure', tw('list.unchecked')));
    list.push(...unsure.map((v) => item(v)));
    // Also while the source looks for what nothing at hand has.
    const isLooking = !isMetric && look.state === 'reading' && list.length === 0;
    if ((isLoading && got.length === 0) || isLooking)
      list.push({ key: ' waits', is: 'waits', rows: 5 });
    const shown = isMetric ? (values?.found ?? 0) : 0;
    if (!isLoading && shown > got.length)
      list.push(note(' type', tq('values.type', { n: count(shown - got.length) })));
    return list;
  }, [
    stood,
    about,
    p.failed,
    filters,
    found,
    look,
    counts,
    isAnywhere,
    failedGroups,
    label,
    labels,
    examples,
    numbers,
    ofMetric,
    values,
    isMetric,
    words,
    rested,
    again,
    further,
    onHand,
  ]);

  useEffect(() => {
    if (words !== '') return;
    const now = new Map<string, Value[]>();
    for (const x of items) {
      if (x.is !== 'row') continue;
      const { v } = x.row;
      now.set(v.label, [...(now.get(v.label) ?? []), v]);
    }
    for (const [l, got] of now) stood.set(l, { about, got });
    for (const l of stood.keys()) if (!now.has(l)) stood.delete(l);
  }, [stood, about, words, items]);

  const tick = (v: Value, not: boolean) => {
    const asked = filters.get(v.label);
    const edit = { do: 'value', label: v.label, value: v.value, not, ...atOf(b.at) } as const;
    const isOn = (not ? asked?.not : asked?.is)?.includes(v.value) === true;
    b.toggle(
      {
        key: `value ${JSON.stringify([b.at, v.label, v.value, not])}`,
        isOn,
        on: carried([{ ...edit, on: true }]),
        off: carried([{ ...edit, on: false }]),
        instead: { of: JSON.stringify([b.at, v.label]), as: not ? 'not' : 'is' },
        kept: v.kept === true && !isOn,
      },
      edit,
    );
  };
  const conditions = label === null ? undefined : filters.get(label);
  const isOn = (not: boolean) =>
    conditions?.other.some((m) => isThere(m) && m.op.startsWith('!') === not) === true;
  const there = (how: 'has' | 'hasNot') => {
    if (label === null) return;
    const edit = { do: 'pattern', label, how, text: '', not: false, ...atOf(b.at) } as const;
    b.toggle({
      key: `there ${JSON.stringify([b.at, label, how])}`,
      isOn: isOn(how === 'has'),
      on: carried([{ ...edit, on: true }]),
      off: carried([{ ...edit, on: false }]),
    });
  };
  /** The condition that the form changes; null: it makes a new one. */
  const [changed, setChanged] = useState<Matcher | null>(null);
  const onWay = (how: Way, text: string) => {
    if (label === null) return;
    const edit = { label, not: false, on: true, ...atOf(b.at) } as const;
    b.press(
      how === 'is' ? { ...edit, do: 'value', value: text } : { ...edit, do: 'pattern', how, text },
    );
    p.onOwn('');
  };

  const row = ({ v, state, bar }: Row, tab: Tab): JSX.Element => {
    const edit = { do: 'value', label: v.label, value: v.value, ...atOf(b.at) } as const;
    const tried =
      state === undefined ? b.dry(`v ${v.label}=${v.value}`, { ...edit, not: false }) : null;
    const no: Refusal | null = tried?.ok === false ? tried.reason : null;
    const half = tried?.ok === true ? tried.said.find((s) => s.key === 'valueOnlyIn') : undefined;
    const n =
      v.n === null ? '' : countWords({ n: v.n, is: v.isAtLeast === true ? 'at_least' : 'exact' });
    const key = v.n === null ? 'values.row.plain' : isMetric ? 'values.row' : 'values.row.metrics';
    return (
      <ValueRow
        {...{ tab, state, bar, words, value: v.value }}
        label={tq(key, { label: v.label, value: v.value, n })}
        n={v.n !== null || words === '' ? n : undefined}
        of={words !== '' && v.label !== hand ? v.label : undefined}
        aside={
          half?.metric === undefined ? undefined : tq('values.onlyIn', { metric: half.metric })
        }
        why={no === null ? null : whyNot(no)}
        onTake={(not) => {
          tick(v, not);
        }}
      />
    );
  };

  const foreign = label !== null && !p.has;
  const metric = b.named[0] ?? '';
  const hasRows = items.some((x) => x.is === 'row');
  const state =
    p.failed || (failedGroups && !hasRows) ? 'failed' : labels === null ? 'reading' : 'all';
  const view: CardView = isAnywhere
    ? {
        ...found,
        isAnswered: words === rested && found.isAnswered,
        // A step further is for a press.
        ...{ hasMore: false, more: nothing },
      }
    : isListed
      ? look
      : plainView(items, state, p.onRetry);
  const isOpen = ['many', 'refused', 'busy', 'reading'].includes(found.state);
  const other = foreign ? (
    <div className={cx(styles['state'])}>
      <p>{tq('values.foreign', { metric, label })}</p>
      <button
        type="button"
        className={cx(styles['link'])}
        onClick={() => {
          b.pressMade((r) =>
            hasMetric(r, b.metrics.listed(metric)?.name ?? metric, b.metrics)
              ? [{ do: 'noMetric' }, { do: 'pattern', label, how: 'has', text: '', not: false }]
              : null,
          );
        }}
      >
        {tq('values.with')}
      </button>
    </div>
  ) : null;

  return (
    <ListCard
      kind="value"
      name={tq('values')}
      title={
        label === null ? (
          <span>{tq('values')}</span>
        ) : (
          <>
            <span data-tip={label} data-tip-cut="">
              {label}
            </span>
            <SmallButton
              icon="x"
              aria-label={tq('values.all')}
              data-tip={tq('values.all')}
              onClick={() => {
                p.onHand(null);
              }}
            />
          </>
        )
      }
      // The label's own row has the number; beside its name there is seldom room for one.
      count={label === null ? tq('values.any') : null}
      search={{
        ...{ value: own, onChange: p.onOwn, all: b.all },
        ...{ label: tq('values.find'), placeholder: tq('values.short') },
      }}
      chosen={chosenValues(b, {
        open: p.onHand,
        pattern: (m) => {
          p.onHand(m.label);
          setChanged(m);
          p.onPatternOpen(true);
        },
        text: p.onText,
      })}
      view={view}
      items={!isListed && !isAnywhere && state === 'failed' ? [] : items}
      row={row}
      onTake={({ v }) => {
        tick(v, false);
      }}
      onWay={label === null || foreign ? null : onWay}
      lookIn={{ labels: p.great, onLook: p.onLook }}
      // What a search through all labels has to say stands at the end of what it found.
      {...(isListed || (isAnywhere && isOpen) ? {} : { note: null })}
      says={{
        none: tq('values.none', { words }),
        nothing: tq('values.nothing'),
        failed: tq('values.failed'),
      }}
      instead={other}
      about={label ?? ''}
      head={
        <>
          {label !== null && !foreign && (
            <div className={cx(styles['switches'])}>
              <SmallButton
                on={isOn(true)}
                aria-pressed={isOn(true)}
                onClick={() => {
                  there('has');
                }}
              >
                {tq('values.there')}
              </SmallButton>
              <SmallButton
                on={isOn(false)}
                aria-pressed={isOn(false)}
                onClick={() => {
                  there('hasNot');
                }}
              >
                {tq('values.missing')}
              </SmallButton>
              <SmallButton
                on={p.isPatternOpen}
                aria-expanded={p.isPatternOpen}
                onClick={() => {
                  setChanged(null);
                  p.onPatternOpen(!p.isPatternOpen);
                }}
              >
                {ts('pattern.open')}
              </SmallButton>
            </div>
          )}
          {label !== null && !foreign && p.isPatternOpen && (
            <PatternForm
              key={`${label} ${changed?.value ?? ''}`}
              b={b}
              label={label}
              old={changed}
              words={words}
              onDone={() => {
                setChanged(null);
                p.onPatternOpen(false);
                p.onOwn('');
              }}
            />
          )}
          {failedGroups && label === null && words === '' && hasRows && (
            <Note text={tq('values.failed')} onRetry={p.onRetry} />
          )}
          {p.partly && <Note text={tq('values.part')} />}
        </>
      }
      onSight={(seen, inGroups) => {
        // Of a group that shows, also when only its values do; what couldn't be read is still wanted.
        if (view.state !== 'failed') onSight(inGroups);
        const now = seen.map((x) => x.v.value);
        if (isListed && now.join('\n') !== inSight.join('\n')) setInSight(now);
      }}
      onKey={({ v, state }, key) => {
        if (key === ' ' || (key === 'Delete' && state !== undefined)) tick(v, state === 'not');
        else if (key === 'x') tick(v, true);
        else if (key === 'p') {
          setChanged(null);
          p.onPatternOpen(true);
        } else return false;
        return true;
      }}
    />
  );
}

const nothing = (): void => undefined;
const isThere = (m: Matcher): boolean => m.values?.length === 1 && m.values[0] === '';
