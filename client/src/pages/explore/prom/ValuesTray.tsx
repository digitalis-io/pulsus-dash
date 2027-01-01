/**
 * The values (T09 §4.9): of the label in hand, those ticked on top, each with its series; without one the first of each
 * label. Typing finds any value, however many there are.
 */
import { useContext, useEffect, useMemo, useState, type JSX } from 'react';
import type { ListCount, ListedValue } from '../../../api/lists';
import type { FacetValues } from '../../../api/promBrowse';
import type { Refusal } from '../../../editor/lang/promql/edit';
import type { Matcher } from '../../../editor/lang/promql/read';
import { useRested } from '../../../explore/lists/rest';
import { useList } from '../../../explore/lists/useList';
import { useLooked } from '../../../explore/lists/useLooked';
import { useSteps } from '../../../explore/lists/useSteps';
import { useNumbers } from '../../../explore/lists/useNumbers';
import { filtersOf, matchersOf } from '../../../explore/prom/asked';
import { carried } from '../../../explore/prom/carry';
import { GROUP_VALUES, type LabelNumbers } from '../../../explore/prom/lists';
import { cutsOf, marked } from '../../../explore/prom/names';
import { conditionWords } from '../../../explore/prom/words';
import { usePhone } from '../../../explore/query/useNarrow';
import { count, tq, whyNot } from '../../../i18n/messages.promPage';
import { ts } from '../../../i18n/messages.promSteps';
import { cx } from '../../../kit/cx';
import styles from '../browse/browse.module.css';
import { CutName } from '../browse/CutName';
import { countWords, leftOf, useListNote } from '../browse/listWords';
import { Tray } from '../browse/Tray';
import { TrayList, type Tab, type TrayItem } from '../browse/TrayList';
import { Marked, SmallButton, Tick, TrayRow, Waiting, type RowState } from '../browse/TrayRow';
import { afterGone, TraysContext } from '../browse/traysContext';
import { useEnter } from '../browse/useEnter';
import { atOf, hasMetric, type Browsing } from './browsing';
import { PatternForm } from './fields/PatternForm';
import { Note, Retry } from './MetricsTray';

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
type Item = TrayItem &
  (
    | {
        readonly what: 'value';
        readonly v: Value;
        readonly state?: RowState;
        readonly bar?: number;
      }
    | { readonly what: 'condition'; readonly m: Matcher }
    | { readonly what: 'heading'; readonly label: string }
    | { readonly what: 'more'; readonly label: string; readonly n: string }
    | { readonly what: 'waits' }
    | { readonly what: 'like' }
    | { readonly what: 'note'; readonly text: string }
    | { readonly what: 'further' }
    | { readonly what: 'again' }
  );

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
  /** Without a metric, how many have what is chosen; null: nothing is, or nobody knows. */
  readonly nMetrics: ListCount | null;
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
}

/** So many of a metric's values are listed; any other is found by typing. */
export const MOST_VALUES = 200;
/** Hits that fill the card: a search through all labels goes no further by itself. */
const ENOUGH = 20;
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

/** About as many letters of a name stand beside the title, and of its end. */
const ROOM = 16;
const END = 9;

/** Of what the values are: of the label in hand; else of the metric, or of those that have what is chosen. */
function Within({
  label,
  named,
  n,
}: {
  readonly label: string | null;
  readonly named: readonly string[];
  readonly n: ListCount | null;
}): JSX.Element {
  const name = label ?? (named.length === 1 ? named[0] : undefined);
  if (name === undefined) {
    const of = named.length === 0 ? n : ({ n: named.length, is: 'exact' } as const);
    return (
      <>
        {of === null
          ? tq('values.any')
          : of.n === 1 && of.is === 'exact'
            ? tq('values.in.one')
            : tq('values.in.n', { n: countWords(of) })}
      </>
    );
  }
  const text =
    label === null ? tq('values.in', { metric: name }) : tq('values.of', { label: name });
  const word = cutsOf([name], ROOM).get(name);
  // A long last word is cut too: both ends of it would leave nothing to read.
  const at = word === undefined ? undefined : Math.max(word, name.length - END);
  return (
    <span className={cx(styles['beside'], styles['twoParts'])} data-tip={text} data-tip-cut="">
      <CutName
        pieces={[{ text, hit: false }]}
        at={at === undefined ? undefined : text.length - name.length + at}
      />
    </span>
  );
}

export function ValuesTray(p: ValuesTrayProps): JSX.Element {
  const trays = useContext(TraysContext);
  const { b, own, hand, labels, values, examples, numbers, ofMetric, onSight, failedGroups } = p;
  const h = usePhone() ? 38 : 28;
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
  const { isGoing, further } = useSteps(found, JSON.stringify([anywhere, rested]), ENOUGH);

  // As the labels: what stood there stays while it is read anew, so that no row goes from under a press.
  const about = b.named.join(' ');
  const [stood] = useState(() => new Map<string, { about: string; got: readonly Value[] }>());

  const { pinned, items } = useMemo(() => {
    const stateOf = (l: string, v: string): RowState | undefined => {
      const f = filters.get(l);
      return f?.is.includes(v) === true ? 'on' : f?.not.includes(v) === true ? 'not' : undefined;
    };
    const item = (v: Value, more: { bar?: number | undefined; pinned?: boolean } = {}): Item => {
      const state = stateOf(v.label, v.value);
      return {
        key: `${v.label}=${v.value}`,
        height: more.pinned === true ? h + 1 : h,
        what: 'value',
        v,
        ...(state === undefined ? {} : { state }),
        ...(more.bar === undefined ? {} : { bar: more.bar }),
      };
    };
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
    const note = (text: string): Item => ({
      key: ' note',
      height: h,
      still: true,
      what: 'note',
      text,
    });

    if (isAnywhere) {
      const { rows, state } = found;
      if (words !== rested || (state === 'reading' && rows.length === 0))
        return {
          pinned: [],
          items: [{ key: ' waits', height: 5 * h, still: true, what: 'waits' } satisfies Item],
        };
      const list: Item[] = rows.map((v) => item({ label: v.label ?? '', value: v.value, n: null }));
      if (state === 'failed' && rows.length > 0) {
        // What was found stays; only the step that failed is asked for again.
        list.push(note(tq('values.failed')));
        list.push({ key: ' again', height: h, what: 'again' });
      } else if (isGoing) list.push({ key: ' waits', height: 2 * h, still: true, what: 'waits' });
      else if (state === 'slow') list.push(note(tq('values.slow')));
      else if (state === 'some' || (state === 'all' && !found.isHere)) {
        list.push(note(tq('values.looked')));
        if (found.hasMore) list.push({ key: ' further', height: h, what: 'further' });
      }
      return { pinned: [], items: list };
    }
    if (label === null) {
      const list: Item[] = [];
      for (const l of labels ?? []) {
        const some = examples.get(l.name);
        const facet = ofMetric.get(l.name);
        const got: readonly Value[] | null = isMetric
          ? (facet?.items.map((v) => ({ label: l.name, value: v.value, n: v.series })) ?? null)
          : (some?.map((v) => ({ label: l.name, value: v.value, n: null })) ?? null);
        list.push({ key: ` ${l.name}`, height: h, still: true, what: 'heading', label: l.name });
        if (got === null) {
          if (failedGroups) continue;
          const was = stay(l.name);
          if (was.length > 0) {
            list.push(...was.slice(0, GROUP_VALUES).map((v) => item(v)));
            continue;
          }
          list.push({ key: ` waits ${l.name}`, height: 2 * h, still: true, what: 'waits' });
          continue;
        }
        for (const v of got.slice(0, GROUP_VALUES)) list.push(item(v));
        const number = isMetric
          ? { n: facet?.distinct ?? 0, is: 'exact' as const }
          : numbers.get(l.name);
        const left = (number?.n ?? 0) - Math.min(got.length, GROUP_VALUES);
        if (number != null && left > 0)
          list.push({
            key: ` more ${l.name}`,
            height: h,
            what: 'more',
            label: l.name,
            n: countWords({ n: left, is: number.is }),
          });
      }
      return { pinned: [], items: list };
    }
    // One label.
    const asked = filters.get(label);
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
    const nOf = (value: string) =>
      isMetric ? { n: got.find((v) => v.value === value)?.n ?? null } : numberOf(value);
    const top = [...(asked?.is ?? []), ...(asked?.not ?? [])];
    const conditions = (asked?.other ?? []).filter((m) => m.values === null || !isThere(m));
    const has = (v: string) => v.toLowerCase().includes(words.toLowerCase());
    const listed = got.filter((v) => !top.includes(v.value) && has(v.value));
    const bar = isMetric ? barsOf(listed.map((v) => v.n)) : () => undefined;
    const list = listed.filter((v) => v.isUnsure !== true).map((v) => item(v, { bar: bar(v.n) }));
    const unsure = listed.filter((v) => v.isUnsure === true);
    if (unsure.length > 0) list.push({ ...note(tq('list.unchecked')), key: ' unsure' });
    list.push(...unsure.map((v) => item(v)));
    // Also while the source looks for what nothing at hand has.
    const isLooking = !isMetric && look.state === 'reading' && list.length === 0;
    if ((isLoading && got.length === 0) || isLooking)
      list.push({ key: ' waits', height: 5 * h, still: true, what: 'waits' });
    const shown = isMetric ? (values?.found ?? 0) : 0;
    // Whatever has these words in it, also what comes later.
    if (words !== '' && list.length > 1) list.unshift({ key: ' like', height: h, what: 'like' });
    if (!isLoading && shown > got.length)
      list.push(note(tq('values.type', { n: count(shown - got.length) })));
    return {
      pinned: [
        ...conditions.map((m): Item => ({
          key: ` ${m.op}${m.value ?? ''}`,
          height: h + 1,
          what: 'condition',
          m,
        })),
        ...top.map((value) => item({ label, value, ...nOf(value) }, { pinned: true })),
      ],
      items: list,
    };
  }, [
    stood,
    about,
    p.failed,
    filters,
    found,
    isGoing,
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
    h,
  ]);

  useEffect(() => {
    if (words !== '') return;
    const now = new Map<string, Value[]>();
    for (const x of [...pinned, ...items])
      if (x.what === 'value') now.set(x.v.label, [...(now.get(x.v.label) ?? []), x.v]);
    for (const [l, got] of now) stood.set(l, { about, got });
    for (const l of stood.keys()) if (!now.has(l)) stood.delete(l);
  }, [stood, about, words, pinned, items]);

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
  const likeWords = () => {
    if (label === null) return;
    b.press({ do: 'pattern', label, how: 'contains', text: words, not: false, ...atOf(b.at) });
    p.onOwn('');
  };
  const drop = ({ label: of, op, value }: Matcher) => {
    if (value !== null) b.press({ do: 'condition', label: of, op, value, ...atOf(b.at) });
  };

  const row = (x: Item, tab: Tab): JSX.Element => {
    switch (x.what) {
      case 'heading':
        return (
          <div role="gridcell" className={cx(styles['heading'])}>
            <button
              type="button"
              tabIndex={-1}
              onClick={() => {
                p.onHand(x.label);
              }}
            >
              {x.label}
            </button>
          </div>
        );
      case 'waits':
        return (
          <div role="gridcell">
            <Waiting rows={x.height / h} />
          </div>
        );
      case 'note':
        return (
          <div role="gridcell" className={cx(styles['note'])}>
            {x.text}
          </div>
        );
      case 'more':
      case 'further':
      case 'again':
      case 'like':
        return (
          <div role="gridcell" className={cx(styles['cell'])}>
            <button
              type="button"
              data-main=""
              tabIndex={tab}
              className={cx(styles['more'])}
              onClick={() => {
                if (x.what === 'more') p.onHand(x.label);
                else if (x.what === 'like') likeWords();
                else if (x.what === 'again') found.retry();
                else further();
              }}
            >
              {x.what === 'more'
                ? tq('values.more', { n: x.n })
                : x.what === 'like'
                  ? ts('pattern.all', { words })
                  : tq(x.what === 'again' ? 'retry' : 'values.further')}
            </button>
          </div>
        );
      case 'condition': {
        const text = conditionWords(x.m);
        const canEdit = !x.m.variable && x.m.values === null;
        return (
          <TrayRow
            tab={tab}
            state="on"
            ticked
            label={`${x.m.label} ${text}`}
            onPress={() => {
              drop(x.m);
            }}
            tools={
              canEdit ? (
                <SmallButton
                  tab={tab}
                  icon="pencil"
                  aria-label={ts('pattern.edit', { words: text })}
                  onClick={() => {
                    setChanged(x.m);
                    p.onPatternOpen(true);
                  }}
                />
              ) : undefined
            }
          >
            <Tick state="on" />
            <span className={cx(styles['name'])} data-tip={text} data-tip-cut="">
              {text}
            </span>
          </TrayRow>
        );
      }
      case 'value': {
        const { v, state } = x;
        const edit = { do: 'value', label: v.label, value: v.value, ...atOf(b.at) } as const;
        const tried =
          state === undefined ? b.dry(`v ${v.label}=${v.value}`, { ...edit, not: false }) : null;
        const no: Refusal | null = tried?.ok === false ? tried.reason : null;
        const half =
          tried?.ok === true ? tried.said.find((s) => s.key === 'valueOnlyIn') : undefined;
        const tip = no !== null ? whyNot(no) : v.value;
        const n =
          v.n === null
            ? ''
            : countWords({ n: v.n, is: v.isAtLeast === true ? 'at_least' : 'exact' });
        const label = { label: v.label, value: v.value, n };
        return (
          <TrayRow
            tab={tab}
            state={state ?? (no === null ? undefined : 'dim')}
            ticked={state !== undefined}
            bar={x.bar}
            label={tq(
              v.n === null ? 'values.row.plain' : isMetric ? 'values.row' : 'values.row.metrics',
              label,
            )}
            onPress={() => {
              tick(v, state === 'not');
            }}
            tools={
              state === 'not' ? undefined : (
                <SmallButton
                  tab={tab}
                  data-quiet=""
                  aria-label={tq('values.not.name', { value: v.value })}
                  onClick={() => {
                    tick(v, true);
                  }}
                >
                  {tq('values.not')}
                </SmallButton>
              )
            }
          >
            <Tick state={state} />
            {words !== '' && label.label !== hand && (
              <span className={cx(styles['label'])}>{v.label}</span>
            )}
            <span
              className={cx(styles['name'])}
              data-tip={tip}
              data-tip-cut={no === null ? '' : undefined}
            >
              {v.value === '' ? '""' : <Marked pieces={marked(v.value, words)} />}
            </span>
            {half?.metric !== undefined && (
              <span className={cx(styles['label'])}>
                {tq('values.onlyIn', { metric: half.metric })}
              </span>
            )}
            {(v.n !== null || words === '') && <span className={cx(styles['number'])}>{n}</span>}
          </TrayRow>
        );
      }
    }
  };

  const foreign = label !== null && !p.has;
  const metric = b.named[0] ?? '';
  const asked = isAnywhere ? found : isListed ? look : null;
  const isFailed =
    asked !== null
      ? asked.state === 'failed' && asked.rows.length === 0
      : p.failed || (failedGroups && !items.some((x) => x.what === 'value'));
  const empty = isFailed ? (
    <div className={cx(styles['state'])} role="status">
      <p>{tq('values.failed')}</p>
      <Retry
        onPress={() => {
          (asked?.retry ?? p.onRetry)();
        }}
      />
    </div>
  ) : foreign ? (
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
  ) : asked !== null && asked.state !== 'none' ? null : words !== '' ? (
    <p className={cx(styles['state'])}>{tq('values.none', { words })}</p>
  ) : pinned.length > 0 || labels === null ? null : (
    <p className={cx(styles['state'])}>{tq('values.nothing')}</p>
  );

  const part = useListNote(look);
  const ofAny = useListNote(found);
  const isOpen = ['many', 'refused', 'busy', 'reading'].includes(found.state);
  const said = isListed ? part : isAnywhere && isOpen ? ofAny : null;
  const isAnswered = isListed
    ? look.isAnswered
    : !isAnywhere || (words === rested && found.isAnswered);
  const onEnter = useEnter(words, isAnswered, () => {
    const v = items.find((x) => x.what === 'value');
    if (v?.what === 'value') tick(v.v, false);
  });
  return (
    <Tray
      kind="value"
      name={label === null ? tq('values') : tq('values.of.name', { label })}
      title={<span>{tq('values')}</span>}
      count={<Within label={label} named={b.named} n={p.nMetrics} />}
      undo={
        label === null ? null : (
          <SmallButton
            icon="x"
            aria-label={tq('values.all')}
            data-tip={tq('values.all')}
            onClick={() => {
              p.onHand(null);
              afterGone(() => trays.into('value'));
            }}
          />
        )
      }
      search={{
        value: own,
        onChange: (w) => {
          p.onOwn(w);
        },
        label: tq('values.find'),
        placeholder: tq('values.short'),
        isDisabled: b.all !== '',
        onEnter,
      }}
      above={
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
          {failedGroups && label === null && words === '' && !isFailed && (
            <Note text={tq('values.failed')} onRetry={p.onRetry} />
          )}
          {said !== null && <Note {...said} />}
          {p.partly && <Note text={tq('values.part')} />}
        </>
      }
    >
      <TrayList
        id="value"
        label={tq('values')}
        pinned={foreign ? [] : pinned}
        items={foreign || isFailed ? [] : items}
        about={`${label ?? ''} ${words}`}
        row={row}
        empty={empty}
        nMore={isListed ? leftOf(look) : 0}
        onMore={isListed ? look.more : undefined}
        onSight={(seen) => {
          // Nothing is drawn then; what couldn't be read is still wanted.
          if (isFailed) return;
          // Of a group that shows, also when only its values do.
          const all = seen.flatMap((x) =>
            x.what === 'heading' || x.what === 'more'
              ? [x.label]
              : x.what === 'value'
                ? [x.v.label]
                : [],
          );
          onSight([...new Set(all)]);
          const now = [...pinned, ...seen].flatMap((x) => (x.what === 'value' ? [x.v.value] : []));
          if (isListed && now.join('\n') !== inSight.join('\n')) setInSight(now);
        }}
        onKey={(x, key) => {
          if (x.what === 'condition' && (key === ' ' || key === 'Delete')) drop(x.m);
          else if (x.what !== 'value') return false;
          else if (key === ' ' || (key === 'Delete' && x.state !== undefined))
            tick(x.v, x.state === 'not');
          else if (key === 'x') tick(x.v, true);
          else if (key === 'p') {
            setChanged(null);
            p.onPatternOpen(true);
          } else return false;
          return true;
        }}
      />
    </Tray>
  );
}

const isThere = (m: Matcher): boolean => m.values?.length === 1 && m.values[0] === '';
