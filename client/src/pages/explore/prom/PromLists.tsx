/**
 * The lists of the page (T09 §4.9): metrics, labels and values one below the other, and over the page the functions, each narrowed by what is chosen in the
 * others, in any order. They are read from the text as it stands, also while it is typed; what they show of the data is
 * about the text that has rested.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import { DialogTrigger } from 'react-aria-components';
import { createPortal } from 'react-dom';
import type { ListCount, ListedName } from '../../../api/lists';
import type { Facets, FacetValues } from '../../../api/promBrowse';
import type { MetricKind, PromEdit } from '../../../editor/lang/promql/edit';
import { functionOf, type FnId } from '../../../editor/lang/promql/functions';
import { useRested } from '../../../explore/lists/rest';
import { useLooked } from '../../../explore/lists/useLooked';
import { useExamples, useNumbers } from '../../../explore/lists/useNumbers';
import {
  chosen,
  filtersOf,
  matchersOf,
  needOf,
  reading as readOnce,
} from '../../../explore/prom/asked';
import { isAlone } from '../../../explore/prom/asks';
import { chosenWords, rowName } from '../../../explore/prom/chosenWords';
import { carried } from '../../../explore/prom/carry';
import { pairingNeed } from '../../../explore/prom/facts';
import { lentLabels, type Lent } from '../../../explore/prom/lent';
import {
  GROUP_VALUES,
  isLabel,
  labelsOfMetric,
  pickLabels,
  type LabelNumbers,
} from '../../../explore/prom/lists';
import type { Metric } from '../../../explore/prom/metrics';
import { longestOf } from '../../../explore/prom/names';
import {
  EVERY_LABEL,
  useAnyLabel,
  useFacets,
  useLenders,
  useMetricsNow,
  useNamed,
  usePairing,
  type PromScope,
} from '../../../explore/prom/reads';
import { useLookAt } from '../../../explore/prom/usePreviews';
import type { Press } from '../../../explore/prom/usePress';
import { askedWords } from '../../../explore/prom/words';
import { isCompared, takenOut, viewOf, type Row } from '../../../explore/prom/view';
import { useDraftText } from '../../../explore/query/draft';
import type { TextQuery } from '../../../explore/query/useTextQuery';
import { count, tq } from '../../../i18n/messages.promPage';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Dialog } from '../../../kit/Dialog';
import { Icon } from '../../../kit/Icon';
import { Popover } from '../../../kit/Popover';
import { MOST_QUERIES, type PromQuery } from '../../../state/promParams';
import { leftOf, useListNote } from '../browse/listWords';
import { Stack, type Folds, type Stacked, type StackHandle } from '../browse/Stack';
import { Tip, useTip } from '../browse/Tip';
import { afterGone, toSearch, TraysContext, type TraysControl } from '../browse/traysContext';
import { AppliedSteps } from './AppliedSteps';
import { dryRun, type Browsing } from './browsing';
import { FunctionsTray, hasFunction } from './FunctionsTray';
import { LabelsTray } from './LabelsTray';
import { MetricsTray, useMetricsList } from './MetricsTray';
import { PageLines, type Beside } from './PageLines';
import styles from './PromPage.module.css';
import { TILES } from './smallChart';
import { MOST_VALUES, ValuesTray } from './ValuesTray';

/** Groups of values of a metric's labels that are read ahead of the rows in sight. */
const MOST_GROUPS = 8;
/** Sides of a query whose labels are read. */
const MOST_SIDES = 6;
const NO_NAMES: ReadonlySet<string> = new Set();
const NO_LABELS: readonly LabelNumbers[] = Object.freeze([]);

/** How many of a list there are without `own`, which are in it or not, as far as is known. */
function without(
  v: {
    readonly total: ListCount | null;
    readonly isHere: boolean;
    readonly rows: readonly ListedName[];
  },
  own: ReadonlySet<string>,
): ListCount | null {
  const left = v.rows.filter((l) => isLabel(l) && !own.has(l.name)).length;
  if (v.isHere) return { n: left, is: 'exact' };
  if (v.total === null) return null;
  const isSeen = v.rows.some((l) => l.name === 'le');
  const n = v.total.n - [...own].filter((l) => isLabel({ name: l })).length - 1;
  return { n: Math.max(left, n), is: isSeen ? v.total.is : 'at_least' };
}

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
  /** Where the lists stand, and where the functions; null: not in sight. */
  readonly left: HTMLElement | null;
  readonly top: HTMLElement | null;
  readonly folds: Folds;
  readonly stack: Ref<StackHandle>;
  /** Goes into the search over everything. */
  readonly toSearch: () => void;
}

export interface PromFit {
  /** To start from, the best first, and how many there are of what was chosen; null: nothing was. */
  readonly tiles: { readonly metrics: readonly Metric[]; readonly n: number | null };
  readonly n: number;
  readonly total: number;
  /** Whether `n` counts the filters too. */
  readonly isKnown: boolean;
  /** The filter that leaves nothing of the metric's series; null: there are some, or nobody knows. */
  readonly empties: { readonly label: string; readonly words: string; readonly n: number } | null;
}

export const NO_TILES: PromFit['tiles'] = { metrics: [], n: null };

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
  const { stack, left: leftAt, top: topAt, folds } = p;
  const { scope, query, all, rate, onFit, onAll } = p;
  const { press, toggle, autoOf } = p.press;
  const { queries, hand: inQuery, onOut, beside } = p;
  const metrics = useMetricsNow(scope);
  // What nobody looks at reads nothing.
  const isSeen = (kind: string) =>
    leftAt !== null && (all.trim() !== '' || !folds.folded.includes(kind));
  const [isBrowsing, setBrowsing] = useState(false);
  const [isFnOpen, setFnOpen] = useState(false);
  /** Opened again while it still goes away it begins anew, with the focus in its search. */
  const [nOpened, setOpened] = useState(0);
  const openFunctions = (isOpen: boolean) => {
    setFnOpen(isOpen);
    if (isOpen) setOpened((n) => n + 1);
    // The next time another one is looked for.
    if (!isOpen) setOwn((o) => ({ ...o, function: '' }));
  };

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

  // The label in hand: the one pressed, else the first that the query filters by.
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  // Another query has a label of its own in hand, and sides of its own.
  const letter = queries[inQuery]?.letter;
  const [seenQuery, setSeenQuery] = useState(letter);
  if (seenQuery !== letter) {
    setSeenQuery(letter);
    setPicked(undefined);
    setSide(null);
  }
  const first = [...filtersOf(selectors).keys()][0] ?? null;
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

  // The labels before there is a metric, and those that it doesn't have.
  const matchers = useMemo(() => matchersOf(leader), [leader]);
  const narrows = !isMetric && (matchers.length > 0 || scope.filters.length > 0);
  const labelAsk = useMemo(
    () => (narrows ? { kind: 'labels' as const, matchers, filters: scope.filters } : EVERY_LABEL),
    [narrows, matchers, scope.filters],
  );
  const looksAtLabels = isSeen('label') || (isSeen('value') && !isMetric && hand === null);
  const labelWords = all === '' ? own.label : all;
  const looked = useLooked(scope, labelAsk, {
    ...{ words: labelWords, enabled: looksAtLabels, pick: pickLabels, term: longestOf },
  });
  // Filters that nobody can look up: then all labels stand there, and are searched.
  const isBroad = narrows && looked.base.state === 'refused' && looked.base.rows.length === 0;
  const every = useAnyLabel(
    scope,
    isBroad ? labelWords : '',
    looksAtLabels && narrows && looked.base.isAnswered,
  );
  const ofAll = narrows ? every.base : looked.base;
  const seenLabels = isBroad ? every : looked;
  const shownLabels = seenLabels.base;
  const uses = useMemo(() => new Map(ofAll.rows.map((l) => [l.name, l.uses])), [ofAll.rows]);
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

  // Here, since a phone draws one card at a time.
  useLookAt(scope, matchers);
  // Numbers for the rows in sight.
  const [labelsSeen, onLabels] = useSeen();
  const [groupsSeen, onGroups] = useSeen();
  const told = useMemo(
    () =>
      new Map(
        shownLabels.rows.flatMap((l) => (l.values === undefined ? [] : [[l.name, l.values]])),
      ),
    [shownLabels.rows],
  );
  const wanted = useMemo(
    () =>
      isMetric ? [] : [...new Set([...groupsSeen, ...labelsSeen])].filter((l) => !told.has(l)),
    [isMetric, groupsSeen, labelsSeen, told],
  );
  const some = useNumbers(scope, labelAsk, wanted);
  const numbers = useMemo(
    (): ReadonlyMap<string, ListCount | null> => new Map([...told, ...some.of]),
    [told, some.of],
  );
  // The read of a number tells the values too, so they are asked for after it.
  const shown3 = useMemo(
    () => (isMetric || hand !== null ? [] : groupsSeen.filter((l) => numbers.has(l))),
    [isMetric, hand, groupsSeen, numbers],
  );
  const examples = useExamples(scope, labelAsk, shown3, GROUP_VALUES);

  const labelOf = useCallback(
    (l: ListedName): LabelNumbers => {
      const c = numbers.get(l.name);
      const isAtLeast = c?.is === 'at_least';
      return { name: l.name, distinct: c?.n ?? null, isAtLeast, isUnsure: !l.checked };
    },
    [numbers],
  );
  const labels = useMemo(() => {
    if (isMetric) return ofMetric;
    const isThere = shownLabels.isAnswered || shownLabels.rows.length > 0;
    return isThere && (shownLabels.state !== 'failed' || shownLabels.rows.length > 0)
      ? shownLabels.rows.filter(isLabel).map(labelOf)
      : null;
  }, [isMetric, ofMetric, shownLabels, labelOf]);
  const isSearch = labelWords.trim() !== '';
  const isPart = useListNote(seenLabels);
  // While those of a metric are read the last ones stay, without their numbers: a row that goes from under the pointer
  // between its down and its up takes the press with it. What the metric hasn't is refused when that is known.
  const [stood, setStood] = useState<readonly LabelNumbers[] | null>(null);
  if (labels !== null && labels !== stood) setStood(labels);
  const isFailed = isMetric
    ? facets[0]?.isError === true
    : shownLabels.state === 'failed' && shownLabels.rows.length === 0;
  const inSight = useMemo(
    () => labels ?? (isFailed ? null : (stood?.map((l) => ({ ...l, distinct: null })) ?? null)),
    [labels, isFailed, stood],
  );
  const ownNames = useMemo(() => new Set(ofMetric?.map((l) => l.name)), [ofMetric]);
  const others = useMemo(() => {
    if (!isMetric || ofMetric === null) return NO_LABELS;
    const rows = looked.rows.filter((l) => !ownNames.has(l.name));
    return rows.map((l) => ({ name: l.name, distinct: null, isUnsure: !l.checked }));
  }, [isMetric, ofMetric, looked.rows, ownNames]);
  const listedLabels = useMemo(
    () => (isSearch && !isMetric && inSight !== null ? seenLabels.rows.map(labelOf) : inSight),
    [isSearch, isMetric, inSight, seenLabels.rows, labelOf],
  );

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

  useNamed(
    scope,
    useMemo(
      () => [
        ...new Set(
          queries.flatMap((q) => readOnce(q.text).selectors.flatMap((s) => s.metric ?? [])),
        ),
      ],
      [queries],
    ),
  );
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
    if (e?.do === 'metric') {
      setOwn((o) => ({ ...o, metric: '' }));
      setBrowsing(false);
    }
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

  const isAll = all.trim() !== '';
  // With a metric its labels and values are what is looked for next: the list of all stands aside, a press away.
  const isShort = named.length > 0 && !isBrowsing && own.metric === '' && !isAll;
  // The tiles below show them too, as long as there is no metric.
  const shown = useMetricsList(b, own.metric, isSeen('metric') || named.length === 0);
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
  const lessOne = useFacets(
    scope,
    suspects.map((x) => x.ask),
  );
  const culprit = lessOne.findIndex((w) => (w.data?.matched ?? 0) > 0);
  const guilty = suspects[culprit]?.f;
  const left = lessOne[culprit]?.data?.matched ?? 0;
  const empties = useMemo(
    () =>
      guilty === undefined ? null : { label: guilty.label, words: askedWords(guilty), n: left },
    [guilty, left],
  );
  const { list } = shown;
  const total = shown.total?.n ?? 0;
  const fits = shown.fit?.n ?? 0;
  /** To start from. Once a metric is chosen they stay as they are until its chart is there: nothing is read for them any more. */
  const tiles = useRef<PromFit['tiles']>(NO_TILES);
  useEffect(() => {
    if (list.chosen.length === 0)
      tiles.current = { metrics: list.good.slice(0, TILES), n: shown.narrowed ? fits : null };
    onFit({
      tiles: tiles.current,
      n: fits,
      total,
      isKnown: shown.isKnown,
      empties,
    });
  }, [onFit, list, total, fits, shown.narrowed, shown.isKnown, empties]);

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

  const retryFacets = () => {
    for (const f of [...facets, ...groups]) if (f.isError) void f.refetch();
  };
  // Without a label in hand the values are the first ones of each.
  const failedGroups =
    hand === null && (isMetric ? groups.some((g) => g.isError) : some.failed || isFailed);
  const retryLabels = () => {
    if (shownLabels.state === 'failed') shownLabels.retry();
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

  const functions = (
    <FunctionsTray
      b={b}
      own={own.function}
      onOwn={setWords('function')}
      onFunction={onFunction}
      onAgain={(fn) => {
        b.press({ do: 'add', fn, arg: { again: true } });
      }}
      // Of the chips over the page nobody sees enough behind an open list.
      onDone={() => {
        openFunctions(false);
        // Found by the search over everything it goes with its list.
        if (isAll) afterGone(p.toSearch);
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
          else beside.set({ line: beside.line === null ? Number(limitOf(p.highest)) : null });
        },
      }}
    />
  );
  const lists: readonly Stacked[] = [
    {
      id: 'metric',
      said: saidWords.metric,
      node: (
        <MetricsTray
          b={b}
          own={own.metric}
          onOwn={setWords('metric')}
          shown={shown}
          onAll={
            isShort
              ? () => {
                  setBrowsing(true);
                }
              : null
          }
        />
      ),
    },
    {
      id: 'label',
      said: saidWords.label,
      node: (
        <LabelsTray
          b={b}
          own={own.label}
          onOwn={setWords('label')}
          hand={hand}
          onHand={onHand}
          onSide={setSide}
          labels={listedLabels}
          kept={labels === null}
          others={others}
          nOthers={isMetric ? without(looked.base, ownNames) : null}
          onMore={seenLabels.more}
          nMore={isMetric && !isSearch ? 0 : leftOf(seenLabels)}
          note={
            isMetric && !isSearch
              ? null
              : isBroad && !isSearch
                ? { text: tq('labels.names') }
                : isPart
          }
          isLooking={isSearch && !seenLabels.isAnswered}
          lent={lent}
          onPattern={(label) => {
            onHand(label);
            setPatternOpen(true);
          }}
          n={
            isMetric
              ? { n: inSight?.length ?? 0, is: 'exact' }
              : isSearch
                ? { n: seenLabels.rows.length, is: seenLabels.isHere ? 'exact' : 'at_least' }
                : without(shownLabels, NO_NAMES)
          }
          total={isMetric || narrows || isSearch ? without(ofAll, NO_NAMES) : null}
          onSight={onLabels}
          // Under filters that nobody can look up there are no numbers either, and the filters are what is said.
          failed={isFailed || (!isMetric && !isBroad && some.failed)}
          onRetry={() => {
            if (isMetric) retryFacets();
            else retryLabels();
          }}
        />
      ),
    },
    {
      id: 'value',
      said: saidWords.value,
      node: (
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
          nMetrics={
            // The number of those that fit the filters, and nothing but these.
            narrows && shown.refused === null && shown.need === null && shown.words.trim() === ''
              ? shown.fit
              : null
          }
          values={values}
          ofMetric={kept.of}
          examples={examples}
          numbers={numbers}
          onSight={onGroups}
          partly={isMetric && facets.some((f) => f.data?.complete === false)}
          failed={isMetric && isFailed}
          failedGroups={failedGroups}
          onRetry={() => {
            if (isMetric) retryFacets();
            else retryLabels();
          }}
        />
      ),
    },
  ];
  return (
    <>
      {leftAt !== null && (
        <In at={leftAt}>
          <Stack
            ref={stack}
            lists={lists}
            // The search goes over them too.
            also={
              isAll && !isFnOpen && hasFunction(all)
                ? { id: 'function', said: saidWords.function, node: functions }
                : null
            }
            folds={folds}
            isSearch={isAll}
          />
        </In>
      )}
      {topAt !== null && (
        <Above
          at={topAt}
          isOpen={isFnOpen}
          nOpened={nOpened}
          onOpenChange={openFunctions}
          list={functions}
        >
          <AppliedSteps
            b={b}
            rows={rows}
            onServerRate={isServerRate ? p.onServerRate : null}
            onEdit={p.onEdit}
            own={beside.cmp === null && beside.line === null ? null : <PageLines b={beside} />}
          />
        </Above>
      )}
    </>
  );
}

/** Elsewhere on the page. */
const In = (p: { readonly at: HTMLElement; readonly children: ReactNode }) =>
  createPortal(p.children, p.at);

/** A list by itself: the keys go from its search into it and back, and nowhere else. */
function OneList({ children }: { readonly children: ReactNode }): JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const enter = useRef<(() => boolean) | null>(null);
  const control = useMemo<TraysControl>(
    () => ({
      enter: (_id, focus) => {
        enter.current = focus;
        return () => {
          if (enter.current === focus) enter.current = null;
        };
      },
      cross: () => false,
      into: () => enter.current?.() === true,
      search: (id) => {
        toSearch(root.current, id);
      },
    }),
    [],
  );
  // One comes to look for something: its search is open, and takes the focus after the box itself.
  useEffect(() => {
    const t = setTimeout(() => {
      const el = root.current?.querySelector('[data-tray]');
      if (el instanceof HTMLElement) toSearch(root.current, el.dataset['tray'] ?? '');
    }, 0);
    return () => {
      clearTimeout(t);
    };
  }, []);
  return (
    <TraysContext.Provider value={control}>
      <div ref={root} className={cx(styles['oneList'])}>
        {children}
      </div>
    </TraysContext.Provider>
  );
}

/** Over the page: the functions of the query, and the button that opens the list of all. */
function Above(p: {
  readonly at: HTMLElement;
  readonly isOpen: boolean;
  /** How often it was opened. */
  readonly nOpened: number;
  readonly onOpenChange: (isOpen: boolean) => void;
  readonly list: ReactNode;
  readonly children: ReactNode;
}): JSX.Element {
  const { tip, on } = useTip();
  return createPortal(
    <div className={cx(styles['functions'])} {...on} data-functions="">
      {p.children}
      <DialogTrigger isOpen={p.isOpen} onOpenChange={p.onOpenChange}>
        <Button variant="ghost" data-functions-open="">
          <Icon name="plus" />
          {tq('functions.open')}
        </Button>
        <Popover placement="bottom start">
          <Dialog aria-label={tq('functions')} className={cx(styles['functionsBox'])}>
            <OneList key={p.nOpened}>{p.list}</OneList>
          </Dialog>
        </Popover>
      </DialogTrigger>
      <Tip tip={tip} />
    </div>,
    p.at,
  );
}

export const fitWords = (f: PromFit): string =>
  tq('live.fit', { n: count(f.n), all: count(f.total) });
