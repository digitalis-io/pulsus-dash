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
import { functionOf, type FnId } from '../../../editor/lang/promql/functions';
import {
  chosen,
  filtersOf,
  groupsOf,
  matchersOf,
  needOf,
  reading as readOnce,
} from '../../../explore/prom/asked';
import { isAlone } from '../../../explore/prom/asks';
import { chosenWords, rowName } from '../../../explore/prom/chosenWords';
import { carried } from '../../../explore/prom/carry';
import { pairingNeed } from '../../../explore/prom/facts';
import { lentLabels, type Lent } from '../../../explore/prom/lent';
import { GROUP_VALUES, labelsOfMetric, type LabelNumbers } from '../../../explore/prom/lists';
import type { Metric } from '../../../explore/prom/metrics';
import {
  startLabels,
  startMetrics,
  useFacets,
  useHeads,
  useLabelHead,
  useLenders,
  useNames,
  usePairing,
  useRested,
  useVisible,
  type PromScope,
} from '../../../explore/prom/reads';
import { useLookAt } from '../../../explore/prom/usePreviews';
import { useMetricsNow, type Press } from '../../../explore/prom/usePress';
import { askedWords } from '../../../explore/prom/words';
import { isCompared, takenOut, viewOf, type Row } from '../../../explore/prom/view';
import { useDraftText } from '../../../explore/query/draft';
import type { TextQuery } from '../../../explore/query/useTextQuery';
import { count, tq } from '../../../i18n/messages.promPage';
import { MOST_QUERIES, type PromQuery } from '../../../state/promParams';
import { Columns } from '../browse/QueryFrame';
import { AppliedSteps } from './AppliedSteps';
import { dryRun, type Browsing } from './browsing';
import { FunctionsTray } from './FunctionsTray';
import { LabelsTray } from './LabelsTray';
import { MetricsTray, useMetricsList } from './MetricsTray';
import { PageLines, type Beside } from './PageLines';
import { MOST_VALUES, ValuesTray } from './ValuesTray';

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
  /** The highest last value of the query in hand, to compare it with. */
  readonly last: number | null;
  /** The same of all that stands on the axis on the left, for a line at a limit. */
  readonly highest: number | null;
  readonly onEdit: () => void;
  /** The metrics that fit, for the tiles; whenever they change. */
  readonly onFit: (f: PromFit) => void;
  /** All queries, and which one the lists are about. */
  readonly queries: readonly PromQuery[];
  readonly hand: number;
  readonly onOut: (at: number) => void;
  /** What is drawn beside them. */
  readonly beside: Beside;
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
const FOR_ALL: ReadonlySet<FnId> = new Set(['rate', 'irate', 'increase', 'resets', 'offset', 'at']);
const NO_LENT: readonly Lent[] = Object.freeze([]);

/** Of which functions one stands at a time, so that another takes its place; null: any number of them. */
function placeOf(id: FnId): string | null {
  const { group, fields } = functionOf(id);
  if (group === 'combine') return fields.includes('each') ? 'top' : group;
  return group === 'counters' || group === 'histograms' ? group : null;
}

export function PromLists(p: PromListsProps): JSX.Element {
  const { scope, query, all, rate, onFit, onAll } = p;
  const { press, toggle, autoOf } = p.press;
  const { queries, hand: inQuery, onOut, beside } = p;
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

  const rows = useMemo(() => viewOf(reading, (name) => metrics.typeOf(name)), [reading, metrics]);
  // What is compared with itself has one side to look at.
  const isOneSided = isCompared(rows);
  const [side, setSide] = useState<number | null>(null);
  const at = side !== null && side < reading.selectors.length && !isOneSided ? side : null;
  const selectors = useMemo(() => chosen(reading, at), [reading, at]);
  const restedOnes = useMemo(() => chosen(asked, at), [asked, at]);
  const named = useMemo(
    () => [...new Set(selectors.flatMap((s) => (s.metric === null ? [] : [s.metric])))],
    [selectors],
  );
  const need = useMemo(() => needOf(reading, auto), [reading, auto]);

  // The label in hand: the one pressed, else the first that is asked about.
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  // Another query has a label of its own in hand, and sides of its own.
  const letter = queries[inQuery]?.letter;
  const [seenQuery, setSeenQuery] = useState(letter);
  if (seenQuery !== letter) {
    setSeenQuery(letter);
    setPicked(undefined);
    setSide(null);
  }
  const first = [...filtersOf(selectors).keys()][0] ?? groupsOf(reading.root)[0] ?? null;
  const hand = picked === undefined ? first : picked;
  const [own, setOwn] = useState({ metric: '', label: '', value: '', function: '' });
  const setWords = (id: keyof typeof own) => (words: string) => {
    setOwn((o) => ({ ...o, [id]: words }));
  };
  const ownValue = useRested(own.value.trim(), own.value.trim() === '');
  const [isPatternOpen, setPatternOpen] = useState(false);
  const onHand = (label: string | null) => {
    setPatternOpen(false);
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
  // While those of a metric are read the last ones stay, without their numbers: a row that goes from under the pointer
  // between its down and its up takes the press with it. What the metric hasn't is refused when that is known.
  const [stood, setStood] = useState<readonly LabelNumbers[] | null>(null);
  if (labels !== null && labels !== stood) setStood(labels);
  const isFailed = isMetric && facets[0]?.isError === true;
  const inSight = useMemo(
    () => labels ?? (isFailed ? null : (stood?.map((l) => ({ ...l, distinct: null })) ?? null)),
    [labels, isFailed, stood],
  );
  const others = useMemo(() => {
    if (!isMetric || ofMetric === null) return NO_LABELS;
    const has = new Set(ofMetric.map((l) => l.name));
    return (everyLabel ?? []).filter((l) => !has.has(l.name) && l.name !== 'le');
  }, [isMetric, ofMetric, everyLabel]);

  // What another metric could lend: about the text that has rested, and only while there is one metric.
  const [only, second] = asked.selectors;
  const lenders = useLenders(
    scope,
    only?.metric == null || second !== undefined || ofMetric === null
      ? null
      : { metric: only.metric, matchers: matchersOf(only) },
  );
  const lent = useMemo(
    () =>
      only?.metric == null || second !== undefined || lenders.data === undefined
        ? NO_LENT
        : lentLabels(lenders.data, new Set(ofMetric?.map((l) => l.name))),
    [only, second, lenders.data, ofMetric],
  );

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
    // Two sides of the same series count them once.
    if (mine.length === 1 || isOneSided) return one;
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
  }, [stamp, hand, isOneSided]);

  const otherQueries = useMemo(() => {
    const by = new Map<string, string[]>();
    queries.forEach(({ text, letter }, at) => {
      if (at === inQuery) return;
      const names = readOnce(text).selectors.flatMap((s) =>
        s.metric === null ? [] : [metrics.listed(s.metric)?.name ?? s.metric],
      );
      for (const name of new Set(names)) by.set(name, [...(by.get(name) ?? []), letter]);
    });
    return by;
  }, [queries, inQuery, metrics]);

  const labelNames = useMemo(() => (labels ?? []).map((l) => l.name), [labels]);
  const base = {
    scope,
    reading,
    auto,
    need,
    at,
    hasSides: reading.selectors.length > 1 && !isOneSided,
    selectors,
    rested: restedOnes,
    metrics,
    isCut: startData?.cut === true,
    named,
    labels: labelNames,
    labelsOf: (metric: string) => scope.facts.labelsOf(metric),
    all,
    queries: {
      letter: isAlone(queries) ? null : (queries[inQuery]?.letter ?? null),
      others: otherQueries,
      isFull: queries.length >= MOST_QUERIES,
      // The words of the search stay: often there is another one to tick.
      add: p.press.add,
      out: (letter: string) => {
        onOut(queries.findIndex((x) => x.letter === letter));
      },
    },
  };
  const { dry, may } = useMemo(
    // While somebody types nobody presses: each row in sight would be tried at each key.
    () => (reading.text === asked.text ? dryRun(base, rate) : { dry: () => null, may: () => null }),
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
    may,
  };

  const shown = useMetricsList(b, own.metric);
  // Nothing is left of the metric's series: which filter is it?
  const [answer] = answers;
  const suspects = useMemo(() => {
    if (leader?.metric == null || answer?.matched !== 0 || answer.series === 0) return [];
    const { metric } = leader;
    return [...filtersOf([leader]).values()].slice(0, MOST_SIDES).map((f) => ({
      f,
      ask: { metric, matchers: matchers.filter((m) => m.label !== f.label) },
    }));
  }, [leader, answer, matchers]);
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
    const ofIt = (all: readonly Row[]) => {
      const mine = all.filter((r) => r.fn === id);
      return FOR_ALL.has(id) ? mine : mine.slice(-1);
    };
    const mine = ofIt(rows);
    if (mine.length === 0 && id === 'rate' && isServerRate) {
      p.onServerRate();
      return;
    }
    const without = (r: typeof reading, all: readonly Row[]) =>
      ofIt(all).flatMap((row) => takenOut(r, row));
    const arg = COMPARES.has(id) ? { arg: { numbers: [limitOf(p.last)] } } : {};
    const place = placeOf(id);
    b.toggle({
      key: `function ${id}`,
      isOn: mine.length > 0,
      on: () => [{ do: 'add', fn: id, ...arg }],
      off: carried(without(reading, rows)),
      offAgain: (r, to) =>
        carried(
          without(
            r,
            viewOf(r, (name) => metrics.typeOf(name)),
          ),
        )(r, {
          ...to,
          step: (n) => n,
        }),
      ...(place === null ? {} : { instead: { of: `function ${place}`, as: id } }),
    });
  };

  // Said beside the metrics; trying again wouldn't help.
  const isBroad = isApiError(under.error, 'tooBroad');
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
  const nameIn = useCallback((name: string) => metrics.listed(name)?.name ?? name, [metrics]);
  const saidWords = useMemo(
    () =>
      chosenWords(reading, selectors, nameIn, [
        ...(isServerRate ? ['rate'] : []),
        ...rows.map(rowName),
        ...(beside.cmp === null ? [] : ['earlier']),
        ...(beside.line === null ? [] : ['limit']),
      ]),
    [reading, selectors, nameIn, isServerRate, rows, beside.cmp, beside.line],
  );
  const hasHand =
    hand === null ||
    !isMetric ||
    ofMetric === null ||
    ofMetric.some((l) => l.name === hand) ||
    hand === 'le';

  return (
    <Columns
      columns={{
        what: {
          title: tq('metrics'),
          said: saidWords.metric,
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
        labels: {
          title: tq('labels'),
          said: saidWords.label,
          card: (
            <LabelsTray
              b={b}
              own={own.label}
              onOwn={setWords('label')}
              hand={hand}
              onHand={onHand}
              onSide={setSide}
              labels={inSight}
              kept={labels === null}
              others={others}
              lent={lent}
              onPattern={(label) => {
                onHand(label);
                setPatternOpen(true);
              }}
              total={isMetric ? 0 : (everyLabel?.length ?? 0)}
              heads={heads}
              onSight={onLabels}
              failed={
                isMetric
                  ? isFailed
                  : allLabels.isError || (under.isError && !isBroad) || some.failed
              }
              onRetry={() => {
                if (isMetric) retryFacets();
                else retryLabels();
              }}
            />
          ),
        },
        values: {
          title: tq('values'),
          said: saidWords.value,
          card: (
            <ValuesTray
              b={b}
              own={own.value}
              onOwn={setWords('value')}
              hand={hand}
              onHand={onHand}
              isPatternOpen={isPatternOpen}
              onPatternOpen={setPatternOpen}
              labels={inSight}
              has={hasHand}
              values={values}
              ofMetric={kept.of}
              heads={heads}
              onSight={onGroups}
              partly={isMetric && facets.some((f) => f.data?.complete === false)}
              failed={isMetric ? isFailed : inHand.isError}
              failedGroups={failedGroups}
              onRetry={() => {
                if (isMetric) retryFacets();
                else if (hand === null) retryLabels();
                else void inHand.refetch();
              }}
            />
          ),
        },
        functions: {
          title: tq('functions'),
          said: saidWords.function,
          card: (
            <FunctionsTray
              b={b}
              own={own.function}
              onOwn={setWords('function')}
              onFunction={onFunction}
              onAgain={(fn) => {
                b.press({ do: 'add', fn, arg: { again: true } });
              }}
              isServerRate={isServerRate}
              rows={rows}
              page={{
                on: new Set([
                  ...(beside.cmp === null ? [] : (['earlier'] as const)),
                  ...(beside.line === null ? [] : (['limit'] as const)),
                ]),
                toggle: (id) => {
                  if (id === 'earlier') beside.set({ cmp: beside.cmp === null ? '1d' : null });
                  else
                    beside.set({ line: beside.line === null ? Number(limitOf(p.highest)) : null });
                },
              }}
              steps={
                <AppliedSteps
                  b={b}
                  rows={rows}
                  onServerRate={isServerRate ? p.onServerRate : null}
                  onEdit={p.onEdit}
                  own={
                    beside.cmp === null && beside.line === null ? null : <PageLines b={beside} />
                  }
                />
              }
            />
          ),
        },
      }}
    />
  );
}

export const fitWords = (f: PromFit): string =>
  tq('live.fit', { n: count(f.n), all: count(f.total) });
