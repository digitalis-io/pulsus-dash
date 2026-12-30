/**
 * The four lists beside each other (T09 §4.9): metrics, labels, values and functions, each narrowed by what is chosen in the
 * others, in any order. They are read from the text as it stands, also while it is typed; what they show of the data is
 * about the text that has rested.
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { isApiError } from '../../../api/types';
import type { Facets, FacetValues, LabelHead } from '../../../api/promBrowse';
import type { MetricKind, PromEdit } from '../../../editor/lang/promql/edit';
import type { FnId } from '../../../editor/lang/promql/functions';
import {
  chosen,
  filtersOf,
  functionAt,
  groupsOf,
  matchersOf,
  needOf,
  reading as readOnce,
} from '../../../explore/prom/asked';
import { carried } from '../../../explore/prom/carry';
import { pairingNeed } from '../../../explore/prom/facts';
import { GROUP_VALUES, labelsOfMetric, type LabelNumbers } from '../../../explore/prom/lists';
import type { Metric } from '../../../explore/prom/metrics';
import {
  startLabels,
  startMetrics,
  useFacets,
  useHeads,
  useLabelHead,
  useNames,
  usePairing,
  useRested,
  useVisible,
  type PromScope,
} from '../../../explore/prom/reads';
import { useLookAt } from '../../../explore/prom/usePreviews';
import { useMetricsNow, type Press } from '../../../explore/prom/usePress';
import { askedWords } from '../../../explore/prom/words';
import { useDraftText } from '../../../explore/query/draft';
import type { TextQuery } from '../../../explore/query/useTextQuery';
import { count, tq } from '../../../i18n/messages.promPage';
import { Trays } from '../browse/Trays';
import type { TraysControl } from '../browse/traysContext';
import { AppliedSteps } from './AppliedSteps';
import { dryRun, type Browsing } from './browsing';
import { FunctionsTray } from './FunctionsTray';
import { LabelsTray } from './LabelsTray';
import { MetricsTray, useMetricsList } from './MetricsTray';
import { MOST_VALUES, ValuesTray } from './ValuesTray';

const SIZES_KEY = 'pulsus-dash.promLists';
/** Groups of values of a metric's labels that are read ahead of the rows in sight. */
const MOST_GROUPS = 8;
/** Sides of a query whose labels are read. */
const MOST_SIDES = 6;
const NO_LABELS: readonly LabelNumbers[] = Object.freeze([]);
const NO_HEADS: ReadonlyMap<string, LabelHead> = new Map();

export interface PromListsProps {
  readonly scope: PromScope;
  readonly query: TextQuery;
  readonly press: Press;
  /** The search over all four. */
  readonly all: string;
  readonly onAll: (words: string) => void;
  /** A press writes no rate for a bare counter, and the server draws none. */
  readonly rate: boolean;
  /** What the server made of the query that is drawn; null before its answer. */
  readonly drawn: { readonly text: string; readonly rateApplied: boolean } | null;
  readonly onServerRate: () => void;
  /** The last value on the chart, for a limit. */
  readonly last: number | null;
  readonly onEdit: () => void;
  readonly control: (c: TraysControl) => void;
  /** The metrics that fit, for the tiles; whenever they change. */
  readonly onFit: (f: PromFit) => void;
}

export interface PromFit {
  /** The best first. */
  readonly metrics: readonly Metric[];
  readonly n: number;
  readonly total: number;
  /** Whether `n` counts the filters too. */
  readonly isKnown: boolean;
  /** The filter that leaves nothing of the metric's series; null: there are some, or nobody knows. */
  readonly empties: { readonly label: string; readonly words: string; readonly n: number } | null;
  /** Something was chosen that they fit. */
  readonly narrowed: boolean;
}

/** Keeps a list of names in the state only when it has changed. */
function useSeen(): readonly [readonly string[], (names: readonly string[]) => void] {
  const [seen, setSeen] = useState('');
  const names = useMemo(() => (seen === '' ? [] : seen.split('\n')), [seen]);
  const set = useCallback((n: readonly string[]) => {
    setSeen(n.join('\n'));
  }, []);
  return [names, set];
}

/** A number to begin a limit with: two figures of the last value. */
const limitOf = (v: number | null): string =>
  v === null || !Number.isFinite(v) ? '0' : String(Number(v.toPrecision(2)));

const onlyGoesUp = (k: MetricKind): boolean => k === 'counter' || k === 'histogram';

const COMPARES: ReadonlySet<FnId> = new Set(['gt', 'gte', 'lt', 'lte', 'eq', 'neq']);
/** These are on or off for all sides at once. */
const FOR_ALL: ReadonlySet<FnId> = new Set(['rate', 'irate', 'increase', 'resets', 'offset']);

export function PromLists(p: PromListsProps): JSX.Element {
  const { scope, query, all, rate, onFit, onAll } = p;
  const { press, toggle, autoOf } = p.press;
  const visible = useVisible();
  const start = useQuery({ ...startMetrics(scope), enabled: visible });
  const allLabels = useQuery({ ...startLabels(scope), enabled: visible });
  const { data: startData } = start;
  const metrics = useMetricsNow(scope);

  const text = useDraftText(query.draft);
  const reading = readOnce(text);
  const auto = autoOf(text);
  // A press is read about at once, typing once it rests; a text that isn't finished keeps what was before.
  const rested = useRested(text, text === query.now());
  const [asked, setAsked] = useState(reading);
  if (rested === reading.text && asked !== reading && reading.error === null) setAsked(reading);

  const [side, setSide] = useState<number | null>(null);
  const at = side !== null && side < reading.selectors.length ? side : null;
  const selectors = useMemo(() => chosen(reading, at), [reading, at]);
  const restedOnes = useMemo(() => chosen(asked, at), [asked, at]);
  const named = useMemo(
    () => [...new Set(selectors.flatMap((s) => (s.metric === null ? [] : [s.metric])))],
    [selectors],
  );
  const need = useMemo(() => needOf(reading, auto), [reading, auto]);

  // The label in hand: the one pressed, else the first that is asked about.
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const first = [...filtersOf(selectors).keys()][0] ?? groupsOf(reading.root)[0] ?? null;
  const hand = picked === undefined ? first : picked;
  const [own, setOwn] = useState({ metric: '', label: '', value: '', function: '' });
  const setWords = (id: keyof typeof own) => (words: string) => {
    setOwn((o) => ({ ...o, [id]: words }));
  };
  const ownValue = useRested(own.value.trim(), own.value.trim() === '');
  const onHand = (label: string | null) => {
    setPicked(label);
    setOwn((o) => ({ ...o, value: '' }));
    onAll('');
  };

  // Of a metric: its labels and the values of the one in hand; of every side, so that presses know them.
  const [leader] = restedOnes;
  const isMetric = leader?.metric != null;
  const asks = useMemo(
    () =>
      restedOnes.slice(0, MOST_SIDES).flatMap((s) =>
        s.metric === null
          ? []
          : [
              {
                metric: s.metric,
                matchers: matchersOf(s),
                ...(hand === null ? {} : { label: hand, limit: MOST_VALUES }),
                ...(hand === null || ownValue === '' ? {} : { contains: ownValue }),
              },
            ],
      ),
    [restedOnes, hand, ownValue],
  );
  const facets = useFacets(scope, asks);
  const pair = useMemo(
    () =>
      asked.selectors.length === 2 ? pairingNeed(asked.selectors[0], asked.selectors[1]) : null,
    [asked],
  );
  const pairing = usePairing(scope, pair);

  const uses = useMemo(
    () => new Map((allLabels.data?.labels ?? []).map((l) => [l.name, l.uses])),
    [allLabels.data],
  );
  const everyLabel = useMemo(
    (): readonly LabelNumbers[] | null =>
      allLabels.data?.labels
        .filter((l) => l.name !== '__name__' && l.name !== 'le')
        .map((l) => ({ name: l.name, distinct: null })) ?? null,
    [allLabels.data],
  );
  const answers = facets.map((f) => f.data);
  // The labels of a metric stay while its numbers are counted anew, for another label in hand or another filter.
  const [before, setBefore] = useState<ReadonlyMap<string, Facets>>(new Map());
  const fresh = asks.flatMap((a, i): (readonly [string, Facets])[] => {
    const f = answers[i];
    return f === undefined || before.get(a.metric) === f ? [] : [[a.metric, f]];
  });
  // Two sides of one metric have the same labels.
  const mayKeep = new Set(asks.map((a) => a.metric)).size === asks.length;
  if (mayKeep && fresh.length > 0) {
    // Those of the other side stay: each answer comes at its own time.
    const asked = new Set(asks.map((a) => a.metric));
    setBefore(new Map([...[...before].filter(([metric]) => asked.has(metric)), ...fresh]));
  }
  const stamp = facets.map((f) => f.dataUpdatedAt).join(' ');
  const ofMetric = useMemo(() => {
    if (!isMetric) return null;
    const by = new Map<string, number>();
    const known = asks.map((a, i) => answers[i] ?? before.get(a.metric));
    for (const f of known)
      for (const l of f?.labels ?? []) by.set(l.name, Math.max(by.get(l.name) ?? 0, l.distinct));
    if (by.size === 0 && known.some((f) => f === undefined)) return null;
    return labelsOfMetric(
      [...by].map(([name, distinct]) => ({ name, distinct })),
      uses,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `answers` is new each time; `stamp` says when one is
  }, [isMetric, stamp, uses, asks, before]);

  // Before a metric: those of the series that match, in the same order.
  const matchers = useMemo(() => matchersOf(leader), [leader]);
  // Here, since a phone draws one card at a time.
  useLookAt(scope, matchers);
  const narrows = !isMetric && (matchers.length > 0 || scope.filters.length > 0);
  const under = useNames(scope, 'labels', matchers, narrows);
  const underNames = narrows ? under.data?.names : undefined;
  const labels = useMemo(() => {
    if (isMetric) return ofMetric;
    if (underNames === undefined) return everyLabel;
    const has = new Set(underNames);
    const known = new Set(everyLabel?.map((l) => l.name));
    return [
      ...(everyLabel ?? []).filter((l) => has.has(l.name)),
      ...underNames
        .filter((n) => n !== '__name__' && !known.has(n))
        .map((name) => ({ name, distinct: null })),
    ];
  }, [isMetric, ofMetric, underNames, everyLabel]);
  const others = useMemo(() => {
    if (!isMetric || ofMetric === null) return NO_LABELS;
    const has = new Set(ofMetric.map((l) => l.name));
    return (everyLabel ?? []).filter((l) => !has.has(l.name) && l.name !== 'le');
  }, [isMetric, ofMetric, everyLabel]);

  // Numbers for the rows in sight.
  const [labelsSeen, onLabels] = useSeen();
  const [groupsSeen, onGroups] = useSeen();
  const wanted = useMemo(
    () => (isMetric ? [] : [...new Set([...groupsSeen, ...labelsSeen])]),
    [isMetric, groupsSeen, labelsSeen],
  );
  const some = useHeads(scope, matchers, wanted);
  const inHand = useLabelHead(scope, matchers, isMetric ? null : hand);
  const heads = useMemo(() => {
    if (isMetric) return NO_HEADS;
    return inHand.data === undefined || hand === null
      ? some.of
      : new Map([...some.of, [hand, inHand.data]]);
  }, [isMetric, some.of, inHand.data, hand]);
  const groupAsks = useMemo(() => {
    if (leader?.metric == null || hand !== null) return [];
    const { metric } = leader;
    return groupsSeen
      .slice(0, MOST_GROUPS)
      .map((label) => ({ metric, matchers, label, limit: GROUP_VALUES }));
  }, [leader, hand, matchers, groupsSeen]);
  const groups = useFacets(scope, groupAsks);
  const groupStamp = groups.map((g) => g.dataUpdatedAt).join(' ');
  const [kept, setKept] = useState<{ about: string; of: ReadonlyMap<string, FacetValues> }>({
    about: '',
    of: new Map(),
  });
  const about = JSON.stringify([scope.range, leader?.metric, matchers]);
  const news = groups.flatMap((g) => (g.data?.values === undefined ? [] : [g.data.values]));
  if (kept.about !== about || news.some((v) => kept.of.get(v.label) !== v))
    setKept({
      about,
      of: new Map([
        ...(kept.about === about ? kept.of : []),
        ...news.map((v) => [v.label, v] as const),
      ]),
    });

  const values = useMemo((): FacetValues | null => {
    const mine = answers.flatMap((f) => (f?.values?.label === hand ? [f.values] : []));
    const [one] = mine;
    if (one === undefined) return null;
    if (mine.length === 1) return one;
    // Of several sides: a value of any.
    const by = new Map<string, number>();
    for (const v of mine)
      for (const i of v.items) by.set(i.value, (by.get(i.value) ?? 0) + i.series);
    const items = [...by].map(([value, series]) => ({ value, series }));
    items.sort((a, b) => b.series - a.series || (a.value < b.value ? -1 : 1));
    const more = Math.max(...mine.map((v) => v.found - v.items.length));
    return {
      label: one.label,
      distinct: Math.max(items.length, ...mine.map((v) => v.distinct)),
      found: items.length + more,
      items,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `answers` is new each time; `stamp` says when one is
  }, [stamp, hand]);

  const base = {
    scope,
    reading,
    auto,
    need,
    at,
    selectors,
    rested: restedOnes,
    metrics,
    isCut: startData?.cut === true,
    named,
    all,
  };
  const dry = useMemo(
    // While somebody types nobody presses: each row in sight would be tried at each key.
    () => (reading.text === asked.text ? dryRun(base, rate) : () => null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- by what a press depends on
    [reading, asked, auto, scope, metrics, rate, stamp, groupStamp, pairing.dataUpdatedAt],
  );
  /** What the lists do of themselves at a press. */
  const settle = (e?: PromEdit) => {
    // What was pressed is in hand from there.
    if (e?.do === 'value') {
      setPicked(e.label);
      // It was found among all labels; its own are looked at now.
      if (e.label !== hand) setOwn((o) => ({ ...o, value: '' }));
    }
    if (e?.do === 'metric') setOwn((o) => ({ ...o, metric: '' }));
    if (all !== '') onAll('');
  };
  const b: Browsing = {
    ...base,
    press: (...edits) => {
      settle(edits[0]);
      press(edits, reading.text);
    },
    pressMade: (make) => {
      settle();
      press(make, reading.text);
    },
    toggle: (t, about) => {
      settle(about);
      toggle(t, reading.text);
    },
    dry,
  };

  const shown = useMetricsList(b, own.metric);
  // Nothing is left of the metric's series: which filter is it?
  const [only] = answers;
  const suspects = useMemo(() => {
    if (leader?.metric == null || only?.matched !== 0 || only.series === 0) return [];
    const { metric } = leader;
    return [...filtersOf([leader]).values()].slice(0, MOST_SIDES).map((f) => ({
      f,
      ask: { metric, matchers: matchers.filter((m) => m.label !== f.label) },
    }));
  }, [leader, only, matchers]);
  const without = useFacets(
    scope,
    suspects.map((x) => x.ask),
  );
  const culprit = without.findIndex((w) => (w.data?.matched ?? 0) > 0);
  const guilty = suspects[culprit]?.f;
  const left = without[culprit]?.data?.matched ?? 0;
  const empties = useMemo(
    () =>
      guilty === undefined ? null : { label: guilty.label, words: askedWords(guilty), n: left },
    [guilty, left],
  );
  const { list } = shown;
  const total = metrics.list.length;
  useEffect(() => {
    onFit({
      metrics: [...list.family, ...list.good].slice(0, 8),
      n: list.fit,
      total,
      isKnown: shown.isKnown,
      empties,
      narrowed: shown.narrowed || shown.words !== '',
    });
  }, [onFit, list, total, shown.narrowed, shown.isKnown, shown.words, empties]);

  // A bare counter is drawn as its rate by the server, and so is a part of a histogram. It says itself when it did.
  const [bare] = reading.selectors;
  const isServerRate =
    rate &&
    bare?.metric != null &&
    reading.root === bare &&
    bare.window === null &&
    bare.offset === null &&
    bare.at === null &&
    (p.drawn?.text === reading.text
      ? p.drawn.rateApplied
      : /_total$/.test(bare.metric) || onlyGoesUp(metrics.typeOf(bare.metric)));
  const onFunction = (id: FnId) => {
    const mine = reading.steps.filter((s) => functionAt(s) === id).map((s) => s.index);
    if (mine.length === 0 && id === 'rate' && isServerRate) {
      p.onServerRate();
      return;
    }
    const dropped = (steps: readonly number[]) =>
      (FOR_ALL.has(id) ? steps : steps.slice(-1)).map((step) => ({ do: 'drop' as const, step }));
    const arg = COMPARES.has(id) ? { arg: { numbers: [limitOf(p.last)] } } : {};
    b.toggle({
      key: `function ${id}`,
      isOn: mine.length > 0,
      on: () => [{ do: 'add', fn: id, ...arg }],
      off: carried(dropped(mine)),
      offAgain: (r, to) =>
        carried(dropped(r.steps.filter((s) => functionAt(s) === id).map((s) => s.index)))(r, {
          ...to,
          step: (n) => n,
        }),
    });
  };

  const [tab, setTab] = useState('metric');
  // Said beside the metrics; trying again wouldn't help.
  const isBroad = isApiError(under.error, 'tooBroad');
  const failedFacets = isMetric && facets[0]?.isError === true;
  const retryFacets = () => {
    for (const f of [...facets, ...groups]) if (f.isError) void f.refetch();
  };
  // Without a label in hand the values are the first ones of each.
  const failedGroups =
    hand === null && (isMetric ? groups.some((g) => g.isError) : some.failed || allLabels.isError);
  const retryLabels = () => {
    if (allLabels.isError) void allLabels.refetch();
    if (under.isError) void under.refetch();
    some.retry();
  };
  const hasHand =
    hand === null ||
    !isMetric ||
    ofMetric === null ||
    ofMetric.some((l) => l.name === hand) ||
    hand === 'le';

  return (
    <Trays
      storageKey={SIZES_KEY}
      tabsLabel={tq('tabs')}
      tab={tab}
      onTab={setTab}
      control={p.control}
      heightLabel={tq('height')}
      widthLabel={(left, right) => tq('width', { left, right })}
      trays={[
        {
          id: 'metric',
          title: tq('metrics'),
          card: (
            <MetricsTray
              b={b}
              own={own.metric}
              onOwn={setWords('metric')}
              shown={shown}
              start={{
                state: start.data !== undefined ? 'there' : start.isError ? 'failed' : 'reading',
                missing: start.data?.missing ?? [],
                retry: () => {
                  void start.refetch();
                },
              }}
            />
          ),
        },
        {
          id: 'label',
          title: tq('labels'),
          card: (
            <LabelsTray
              b={b}
              own={own.label}
              onOwn={setWords('label')}
              hand={hand}
              onHand={onHand}
              onSide={setSide}
              labels={labels}
              others={others}
              total={isMetric ? 0 : (everyLabel?.length ?? 0)}
              heads={heads}
              onSight={onLabels}
              failed={
                isMetric
                  ? failedFacets
                  : allLabels.isError || (under.isError && !isBroad) || some.failed
              }
              onRetry={() => {
                if (isMetric) retryFacets();
                else retryLabels();
              }}
            />
          ),
        },
        {
          id: 'value',
          title: tq('values'),
          card: (
            <ValuesTray
              b={b}
              own={own.value}
              onOwn={setWords('value')}
              hand={hand}
              onHand={onHand}
              labels={labels}
              has={hasHand}
              values={values}
              ofMetric={kept.of}
              heads={heads}
              onSight={onGroups}
              partly={isMetric && facets.some((f) => f.data?.complete === false)}
              failed={isMetric ? failedFacets : inHand.isError}
              failedGroups={failedGroups}
              onRetry={() => {
                if (isMetric) retryFacets();
                else if (hand === null) retryLabels();
                else void inHand.refetch();
              }}
            />
          ),
        },
        {
          id: 'function',
          title: tq('functions'),
          card: (
            <FunctionsTray
              b={b}
              own={own.function}
              onOwn={setWords('function')}
              onFunction={onFunction}
              isServerRate={isServerRate}
              steps={
                <AppliedSteps
                  reading={reading}
                  auto={auto}
                  onServerRate={isServerRate ? p.onServerRate : null}
                  onDrop={(step) => {
                    b.press({ do: 'drop', step });
                  }}
                  onEdit={p.onEdit}
                />
              }
            />
          ),
        },
      ]}
    />
  );
}

export const fitWords = (f: PromFit): string =>
  tq('live.fit', { n: count(f.n), all: count(f.total) });
