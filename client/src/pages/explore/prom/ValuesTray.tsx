/**
 * The values (T09 §4.9): of the label in hand, those ticked on top, each with its series; without one the first of each
 * label. Typing finds any value, however many there are.
 */
import { useEffect, useMemo, useState, type JSX } from 'react';
import type { FacetValues, LabelHead } from '../../../api/promBrowse';
import type { Refusal } from '../../../editor/lang/promql/edit';
import type { Matcher } from '../../../editor/lang/promql/read';
import { filtersOf, matchersOf } from '../../../explore/prom/asked';
import { carried } from '../../../explore/prom/carry';
import { GROUP_VALUES, type LabelNumbers } from '../../../explore/prom/lists';
import { marked } from '../../../explore/prom/names';
import { conditionWords } from '../../../explore/prom/words';
import { useFoundValues, useRested } from '../../../explore/prom/reads';
import { usePhone } from '../../../explore/query/useNarrow';
import { count, tq, whyNot } from '../../../i18n/messages.promPage';
import { ts } from '../../../i18n/messages.promSteps';
import { cx } from '../../../kit/cx';
import styles from '../browse/browse.module.css';
import { Tray } from '../browse/Tray';
import { TrayList, type Tab, type TrayItem } from '../browse/TrayList';
import { Marked, SmallButton, Tick, TrayRow, Waiting, type RowState } from '../browse/TrayRow';
import { atOf, hasMetric, type Browsing } from './browsing';
import { PatternForm } from './fields/PatternForm';
import { Note, Retry } from './MetricsTray';

interface Value {
  readonly label: string;
  readonly value: string;
  /** Series, or metrics before there is one; null: not known. */
  readonly n: number | null;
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
    | { readonly what: 'more'; readonly label: string; readonly n: number }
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
  /** The values of the label in hand on the metric, those with the words when there are some; null while they are read. */
  readonly values: FacetValues | null;
  /** Without a label in hand, the first values of the labels on the metric. */
  readonly ofMetric: ReadonlyMap<string, FacetValues>;
  readonly heads: ReadonlyMap<string, LabelHead>;
  readonly onSight: (labels: readonly string[]) => void;
  readonly partly: boolean;
  readonly failed: boolean;
  /** Without a label in hand: those of some labels couldn't be read. */
  readonly failedGroups: boolean;
  readonly onRetry: () => void;
}

/** So many of a metric's values are listed; any other is found by typing. */
export const MOST_VALUES = 200;
const NO_MATCHERS: readonly never[] = [];

/** A bar for each of the values as long as its number, but none when they are all about the same. */
function barsOf(ns: readonly (number | null)[]): (n: number | null) => number | undefined {
  const known = ns.filter((n) => n !== null);
  const most = Math.max(0, ...known);
  if (known.length < 2 || Math.min(...known) > 0.9 * most) return () => undefined;
  return (n) => (n === null ? undefined : n / most);
}

export function ValuesTray(p: ValuesTrayProps): JSX.Element {
  const { b, own, hand, labels, values, heads, ofMetric, onSight, failedGroups } = p;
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
  /** The words are asked of the source; those of a metric's label are answered with its series. */
  const isAsked = rested !== '' && (label === null || (p.has && !isMetric));
  const found = useFoundValues(
    b.scope,
    { contains: rested, label, matchers: isAsked ? matchers : NO_MATCHERS },
    isAsked,
  );
  const { fetchNextPage, isFetching, isError: isFoundFailed } = found;

  // As the labels: what stood there stays while it is read anew, so that no row goes from under a press.
  const about = b.named.join(' ');
  const [stood] = useState(() => new Map<string, { about: string; got: readonly Value[] }>());

  const {
    pinned,
    items,
    count: total,
  } = useMemo(() => {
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

    if (words !== '' && !(isMetric && label !== null)) {
      const pages = found.data?.pages ?? [];
      const list: Item[] = pages.flatMap((page) => page.found.map((v) => item({ ...v, n: null })));
      const last = pages.at(-1);
      if (words !== rested || (isFetching && list.length === 0))
        return {
          pinned: [],
          items: [{ key: ' waits', height: 5 * h, still: true, what: 'waits' } satisfies Item],
          count: null,
        };
      if (last !== undefined && isFoundFailed && !isFetching) {
        // What was found stays; only the step that failed is asked for again.
        list.push(note(tq('values.failed')));
        list.push({ key: ' again', height: h, what: 'again' });
      } else if (last !== undefined && last.searched < last.of) {
        list.push(note(tq('values.looked', { n: count(last.searched), of: count(last.of) })));
        list.push({ key: ' further', height: h, what: 'further' });
      } else if (last?.more === true) list.push(note(tq('values.many')));
      return { pinned: [], items: list, count: null };
    }
    if (label === null) {
      const list: Item[] = [];
      for (const l of labels ?? []) {
        const head = heads.get(l.name);
        const facet = ofMetric.get(l.name);
        const got: readonly Value[] | null = isMetric
          ? (facet?.items.map((v) => ({ label: l.name, value: v.value, n: v.series })) ?? null)
          : (head?.items.map((v) => ({ label: l.name, value: v.value, n: v.metrics })) ?? null);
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
        const all = isMetric ? (facet?.distinct ?? 0) : (head?.distinct ?? 0);
        if (all > GROUP_VALUES)
          list.push({
            key: ` more ${l.name}`,
            height: h,
            what: 'more',
            label: l.name,
            n: all - GROUP_VALUES,
          });
      }
      return { pinned: [], items: list, count: null };
    }
    // One label.
    const asked = filters.get(label);
    const head = heads.get(label);
    const isLoading = isMetric ? values === null : head === undefined;
    const got: readonly Value[] = isLoading
      ? p.failed
        ? []
        : stay(label)
      : isMetric
        ? (values?.items ?? []).map((v) => ({ label, value: v.value, n: v.series }))
        : (head?.items ?? []).map((v) => ({ label, value: v.value, n: v.metrics }));
    const all = isMetric ? (values?.distinct ?? null) : (head?.distinct ?? null);
    const nOf = (value: string) => got.find((v) => v.value === value)?.n ?? null;
    const top = [...(asked?.is ?? []), ...(asked?.not ?? [])];
    const conditions = (asked?.other ?? []).filter((m) => m.values === null || !isThere(m));
    const has = (v: string) => v.toLowerCase().includes(words.toLowerCase());
    const listed = got.filter((v) => !top.includes(v.value) && has(v.value));
    const bar = isMetric ? barsOf(listed.map((v) => v.n)) : () => undefined;
    const list = listed.map((v) => item(v, { bar: bar(v.n) }));
    if (isLoading && got.length === 0)
      list.push({ key: ' waits', height: 5 * h, still: true, what: 'waits' });
    const shown = isMetric ? (values?.found ?? 0) : (all ?? 0);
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
        ...top.map((value) => item({ label, value, n: nOf(value) }, { pinned: true })),
      ],
      items: list,
      count: all,
    };
  }, [
    stood,
    about,
    p.failed,
    filters,
    found.data,
    isFetching,
    isFoundFailed,
    failedGroups,
    label,
    labels,
    heads,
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
                else void fetchNextPage();
              }}
            >
              {x.what === 'more'
                ? tq('values.more', { n: count(x.n) })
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
        const n = v.n === null ? '' : count(v.n);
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
  const isSearch = words !== '' && !(isMetric && label !== null);
  const isFailed = isSearch
    ? isFoundFailed && found.data === undefined
    : p.failed || (failedGroups && !items.some((x) => x.what === 'value'));
  const empty = isFailed ? (
    <div className={cx(styles['state'])} role="status">
      <p>{tq('values.failed')}</p>
      <Retry
        onPress={() => {
          if (isSearch) void found.refetch();
          else p.onRetry();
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
  ) : words !== '' ? (
    <p className={cx(styles['state'])}>{tq('values.none', { words })}</p>
  ) : pinned.length > 0 || labels === null ? null : (
    <p className={cx(styles['state'])}>{tq('values.nothing')}</p>
  );

  const isAtLeast = label !== null && !isMetric && heads.get(label)?.capped === true;
  const showsCount =
    label === null
      ? tq('values.any')
      : total === null || foreign
        ? null
        : count(total) + (isAtLeast ? '+' : '');
  return (
    <Tray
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
      count={label === null ? showsCount : null}
      search={{
        value: own,
        onChange: (w) => {
          p.onOwn(w);
        },
        label: tq('values.find'),
        placeholder: tq('values.short'),
        isDisabled: b.all !== '',
        onEnter: () => {
          const v = items.find((x) => x.what === 'value');
          if (v?.what === 'value') tick(v.v, false);
        },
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
