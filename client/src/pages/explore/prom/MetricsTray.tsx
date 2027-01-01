/**
 * The metrics (T09 §4.9): those that fit the filters and the functions, the most used on boards first; the chosen one on
 * top with what is known of it, then its family.
 */
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import type { ListCount } from '../../../api/lists';
import { REST_MS, useRested } from '../../../explore/lists/rest';
import { useLooked } from '../../../explore/lists/useLooked';
import type { ListState } from '../../../explore/lists/useList';
import { metricsList, pickMetrics, type MetricsList } from '../../../explore/prom/lists';
import { matchersOf } from '../../../explore/prom/asked';
import { canon } from '../../../explore/prom/facts';
import { chartName, type Metric } from '../../../explore/prom/metrics';
import { alikeOf, cutsOf, longestOf, marked } from '../../../explore/prom/names';
import { useAnyMetric, useFamily, useFits } from '../../../explore/prom/reads';
import { STILL_MS, usePreview, useWant, type Previews } from '../../../explore/prom/usePreviews';
import { usePhone } from '../../../explore/query/useNarrow';
import { count, tq, typeWords } from '../../../i18n/messages.promPage';
import { cx } from '../../../kit/cx';
import styles from '../browse/browse.module.css';
import { CutName } from '../browse/CutName';
import { countWords, leftOf, useListNote } from '../browse/listWords';
import { MiniLine } from '../browse/MiniLine';
import { Tray } from '../browse/Tray';
import { TrayList, type Tab, type TrayItem } from '../browse/TrayList';
import { SmallButton, Tick, TrayRow, Waiting } from '../browse/TrayRow';
import { useEnter } from '../browse/useEnter';
import { atOf, hasMetric, type Browsing, type Queries } from './browsing';
import { chartWords, seriesWords } from './smallChart';
import { TypeIcon } from './TypeIcon';

/** The filters can't be looked up: then all metrics stand there, and that is said. */
const LOST: ReadonlySet<ListState> = new Set(['failed', 'refused', 'slow', 'busy']);

/** The metrics that fit, for the list and for the tiles below. */
export function useMetricsList(b: Browsing, own: string, enabled: boolean) {
  const { scope, metrics, named } = b;
  const [first] = b.rested;
  const matchers = useMemo(() => matchersOf(first), [first]);
  const isFiltered = matchers.length + scope.filters.length > 0;
  // Only before there is a metric: another one may take the place of one that needs a rate, which then goes.
  const need = named.length === 0 ? b.need : null;
  const words = b.all === '' ? own : b.all;
  const ask = useMemo(
    () => ({
      kind: 'metrics' as const,
      matchers,
      filters: scope.filters,
      ...(need === null ? {} : { types: [...need.types, 'unknown' as const] }),
    }),
    [matchers, scope.filters, need],
  );
  const narrows = isFiltered || need !== null;
  const under = useLooked(scope, ask, {
    ...{ words, enabled, pick: pickMetrics },
    ...{ term: longestOf, alike: alikeOf },
  });
  const every = useAnyMetric(scope, words, enabled && narrows && under.base.isAnswered);
  const isLost = narrows && under.base.rows.length === 0 && LOST.has(under.base.state);
  const isUntyped = under.rows.length === 0 && under.missing.includes('types');
  const shown = isLost ? every : under;

  // While others are looked up the ones before stay.
  const about = `${scope.tenant} ${words}`;
  const [stood, setStood] = useState({ about, rows: shown.rows });
  const isWaiting = shown.rows.length === 0 && shown.state === 'reading';
  if (!isWaiting && (stood.rows !== shown.rows || stood.about !== about))
    setStood({ about, rows: shown.rows });
  const isKept = isWaiting && stood.about === about && stood.rows.length > 0;
  const fit = isKept ? stood.rows : shown.rows;

  const [only] = named;
  const isSearch = words.trim() !== '';
  const kin = useFamily(
    scope,
    ask,
    enabled && !isSearch && only !== undefined && under.base.isAnswered
      ? (metrics.listed(only)?.name ?? only)
      : null,
  );
  const isSure = (c: ListCount | null) => c !== null && c.is !== 'at_least';
  // Of one that isn't listed nobody can say that it doesn't fit before all that do are there, or it was asked about.
  const isCounted = isSure(under.total) && isSure(every.base.total);
  const mustCheck = !isSearch && !under.isHere && !under.hasMore && isCounted;
  const hasRest = narrows && !isLost && under.isAnswered && (under.isHere || mustCheck);
  const list = useMemo(
    () => metricsList({ metrics, named, fit, kin, all: hasRest ? every.rows : [] }),
    [metrics, named, fit, kin, hasRest, every.rows],
  );
  const total = (narrows ? every : under).base.total;
  const counted: ListCount | null = !isSearch
    ? shown.total
    : shown.isAnswered
      ? { n: fit.length, is: shown.isHere ? 'exact' : 'at_least' }
      : null;
  const rest: ListCount | null = !hasRest
    ? null
    : !isSearch && isSure(total) && isSure(counted)
      ? { n: (total?.n ?? 0) - (counted?.n ?? 0), is: 'exact' }
      : { n: list.rest.length, is: every.isHere ? 'exact' : 'at_least' };
  return {
    list,
    words,
    view: shown,
    /** Further rows, also of those that don't fit. */
    onMore: isKept ? undefined : shown.more,
    onMoreRest: hasRest ? every.more : undefined,
    /** The filters, where each of the rest has to be looked up by them first. */
    check: mustCheck ? ask : null,
    isWaiting: isWaiting && !isKept,
    isKept,
    /** Nothing fits that could be told, as the types are missing. */
    isUntyped,
    need,
    narrowed: (narrows && !isLost) || isSearch,
    /** How many fit, how many don't, and how many there are; null: nobody knows. */
    fit: isKept ? null : counted,
    rest,
    total,
    /** The filters have been looked up, or there are none, and the number is a whole one. */
    isKnown: !isLost && !isKept && isSure(counted),
    /** Which filters nobody can look up. */
    refused: !isLost ? null : under.base.state === 'refused' ? 'broad' : 'failed',
    retry: () => {
      if (isLost) under.base.retry();
      if (!isLost || isSearch) under.retry();
    },
  } as const;
}
export type MetricsShown = ReturnType<typeof useMetricsList>;

type Item = TrayItem &
  (
    | { readonly what: 'metric'; readonly m: Metric; readonly as: 'chosen' | 'fits' | 'dim' }
    | { readonly what: 'about'; readonly m: Metric }
    | { readonly what: 'heading'; readonly text: string }
    | { readonly what: 'rest' }
  );

export interface MetricsTrayProps {
  readonly b: Browsing;
  readonly own: string;
  readonly onOwn: (words: string) => void;
  readonly shown: MetricsShown;
  /** Only what is chosen shows, and this opens the list; null: the whole list. */
  readonly onAll: (() => void) | null;
}

function itemsOf(l: MetricsList, hasRest: boolean, open: boolean, h: number): readonly Item[] {
  const row = (m: Metric, as: 'fits' | 'dim'): Item => ({
    key: m.name,
    height: h,
    what: 'metric',
    m,
    as,
  });
  const heading = (key: string, text: string): Item => ({
    key,
    height: h,
    still: true,
    what: 'heading',
    text,
  });
  const out: Item[] = [];
  if (l.family.length > 0) {
    out.push(heading('h family', tq('metrics.family')));
    for (const m of l.family) out.push(row(m, 'fits'));
    if (l.good.length > 0) out.push(heading('h others', tq('metrics.others')));
  }
  const isSure = (m: Metric) => m.checked !== false;
  for (const m of l.good.filter(isSure)) out.push(row(m, 'fits'));
  const unsure = l.good.filter((m) => !isSure(m));
  if (unsure.length > 0) out.push(heading('h unsure', tq('list.unchecked')));
  for (const m of unsure) out.push(row(m, 'fits'));
  if (hasRest) out.push({ key: 'rest', height: h, what: 'rest' });
  if (open) for (const m of l.rest) out.push(row(m, 'dim'));
  return out;
}

/** About as many letters of a name show in a row, beside its small chart. */
const ROOM = 22;

const NO_ITEMS: readonly Item[] = Object.freeze([]);

/** The metrics among some rows that have a small chart: those that don't fit have none. */
const charted = (xs: readonly Item[]): readonly string[] =>
  xs.flatMap((x) => (x.what === 'metric' && x.as !== 'dim' ? [chartName(x.m)] : []));

export function MetricsTray({ b, own, onOwn, shown, onAll }: MetricsTrayProps): JSX.Element {
  const { list, words, need, refused, view, total } = shown;
  const h = usePhone() ? 38 : 28;
  const [open, setOpen] = useState(false);
  const hasRest = (shown.rest?.n ?? 0) > 0;
  const fits = useFits(b.scope, open ? shown.check : null, list.rest);
  const isChecked = shown.check === null || fits.of.size >= list.rest.length;
  const items = useMemo(() => {
    const rest =
      shown.check === null ? list.rest : list.rest.filter((m) => fits.of.get(m.name) === false);
    return itemsOf({ ...list, rest }, hasRest, open, h);
  }, [list, hasRest, open, h, shown.check, fits]);
  const pinned = useMemo(
    () =>
      list.chosen.flatMap((m): Item[] => [
        { key: m.name, height: h + 1, what: 'metric', m, as: 'chosen' },
        { key: `about ${m.name}`, height: 20, still: true, what: 'about', m },
      ]),
    [list.chosen, h],
  );
  const cuts = useMemo(
    () =>
      cutsOf(
        [list.chosen, list.family, list.good, list.rest].flatMap((l) => l.map((m) => m.name)),
        ROOM,
      ),
    [list],
  );
  const { previews } = b.scope;
  const { rested, metrics } = b;
  // The charts go by the filters of the first selector; what the query filters in another way has none.
  const others = useMemo(() => {
    const nameOf = (metric: string | null) => metrics.listed(metric ?? '')?.name ?? metric;
    const lead = canon(matchersOf(rested[0]));
    const names = new Set(
      rested.flatMap((s) => (canon(matchersOf(s)) === lead ? [] : [nameOf(s.metric)])),
    );
    // One metric on both sides, as in a share of errors, has the chart of the first.
    names.delete(nameOf(rested[0]?.metric ?? null));
    return names;
  }, [rested, metrics]);
  useWant(
    previews,
    'chosen',
    useMemo(() => {
      // A name that is being typed isn't one yet.
      const names = new Set(rested.map((s) => metrics.listed(s.metric ?? '')?.name ?? s.metric));
      return list.chosen.filter((m) => names.has(m.name) && !others.has(m.name)).map(chartName);
    }, [list.chosen, rested, metrics, others]),
  );
  const isTyping = useRested(words, words === '') !== words;
  const onSight = useCallback(
    (xs: readonly Item[]) => {
      previews.want('rows', charted(xs), isTyping ? REST_MS : STILL_MS);
    },
    [previews, isTyping],
  );
  useEffect(
    () => () => {
      previews.want('rows', []);
    },
    [previews],
  );
  const choose = (m: Metric) => {
    b.press({ do: 'metric', name: m.name, ...atOf(b.at) });
  };
  const { queries } = b;
  /** Beside the query in hand, or out again. One without a metric gets it. */
  const tick = (m: Metric) => {
    const last = queries.others.get(m.name)?.at(-1);
    if (last !== undefined) queries.out(last);
    else if (b.named.length === 0) choose(m);
    else if (!queries.isFull) queries.add(m.name);
  };
  const remove = (m: Metric) => {
    b.pressMade((r) => (hasMetric(r, m.name, b.metrics) ? [{ do: 'noMetric' }] : null));
    if (own !== '') onOwn('');
  };
  const why = (m: Metric): string => {
    const { name } = typeWords(m.type);
    return need !== null && m.type !== 'unknown' && !need.types.includes(m.type)
      ? tq('metrics.dim.fn', { type: name, fn: need.fn })
      : tq('metrics.dim.filter');
  };

  const row = (x: Item, tab: Tab): JSX.Element => {
    switch (x.what) {
      case 'heading':
        return (
          <div role="gridcell" className={cx(styles['heading'])}>
            {x.text}
          </div>
        );
      case 'about': {
        const { m } = x;
        const about = [
          typeWords(m.type).name,
          m.unit,
          m.series === null
            ? ''
            : m.isAbout === true
              ? tq('metrics.series.about', { n: count(m.series) })
              : seriesWords(m.series),
          m.help,
        ].filter((s) => s !== '');
        const text = about.join(' · ');
        return (
          <div role="gridcell" className={cx(styles['note'])}>
            <span className={cx(styles['words'])} data-tip={text} data-tip-cut="">
              {text}
            </span>
          </div>
        );
      }
      case 'rest':
        return (
          <div role="gridcell" className={cx(styles['cell'])}>
            <button
              type="button"
              data-main=""
              tabIndex={tab}
              className={cx(styles['more'])}
              onClick={() => {
                setOpen(!open);
              }}
            >
              {open
                ? tq('metrics.rest.hide')
                : tq('metrics.rest', { n: shown.rest === null ? '' : countWords(shown.rest) })}
            </button>
          </div>
        );
      case 'metric': {
        const { m, as } = x;
        return (
          <MetricRow
            m={m}
            as={as}
            tab={tab}
            previews={previews}
            isOther={as === 'chosen' && others.has(m.name)}
            words={words}
            cut={cuts.get(m.name)}
            why={as === 'dim' ? why(m) : null}
            queries={queries}
            canTick={b.named.length > 0}
            onTick={() => {
              tick(m);
            }}
            onChoose={() => {
              choose(m);
            }}
            onRemove={
              as === 'chosen' && list.chosen.length === 1
                ? () => {
                    remove(m);
                  }
                : null
            }
          />
        );
      }
    }
  };

  // As they stand: those that nobody has looked up are below the others.
  const first = items.find((x) => x.what === 'metric');
  // With nothing else there, one that doesn't fit is the one that is meant.
  const best = first?.what === 'metric' ? first.m : list.rest[0];
  const onEnter = useEnter(words, view.isAnswered, () => {
    if (best !== undefined) choose(best);
  });
  const isEmpty = view.base.state === 'none' && !shown.narrowed;
  const empty = shown.isWaiting ? (
    <Waiting />
  ) : view.state === 'failed' ? (
    <div className={cx(styles['state'])} role="status">
      <p>{tq('metrics.failed')}</p>
      <Retry onPress={shown.retry} />
    </div>
  ) : isEmpty ? (
    <p className={cx(styles['state'])}>{tq('metrics.empty')}</p>
  ) : list.chosen.length > 0 || view.state !== 'none' ? null : (
    <p className={cx(styles['state'])}>
      {words === '' ? tq('metrics.none.all') : tq('metrics.none', { words })}
    </p>
  );
  const isPart = useListNote(shown.isKept ? { ...view, rows: list.good } : view);
  // Of use only while a metric is still looked for.
  const isIdle = refused === 'broad' && list.chosen.length > 0 && words === '';
  const about = shown.isUntyped
    ? { text: tq('metrics.types'), onRetry: shown.retry }
    : refused !== null
      ? refused === 'broad'
        ? { text: tq('metrics.broad') }
        : { text: tq('metrics.names'), onRetry: shown.retry }
      : view.missing.includes('types')
        ? { text: tq('metrics.types'), onRetry: shown.retry }
        : open && fits.failed
          ? { text: tq('metrics.fits'), onRetry: fits.retry }
          : isPart;
  const note = isIdle || about === null ? null : <Note {...about} />;
  const n = shown.fit === null ? null : countWords(shown.fit);
  const all = total === null ? null : countWords(total);
  return (
    <Tray
      kind="metric"
      title={<span>{tq('metrics')}</span>}
      name={tq('metrics')}
      count={
        isEmpty ? null : n === null || all === null || !shown.narrowed ? n : tq('of', { n, all })
      }
      search={{
        value: own,
        onChange: onOwn,
        label: tq('metrics.find'),
        placeholder: tq('words'),
        isDisabled: b.all !== '',
        onEnter,
      }}
      above={onAll === null ? note : null}
    >
      <TrayList
        id="metric"
        label={tq('metrics')}
        pinned={pinned}
        items={onAll === null ? items : NO_ITEMS}
        about={words}
        row={row}
        onSight={onSight}
        onMore={open && hasRest ? (isChecked ? shown.onMoreRest : undefined) : shown.onMore}
        empty={empty}
        nMore={leftOf(view)}
        onKey={(x, key) => {
          if (x.what === 'metric' && x.as === 'chosen' && (key === ' ' || key === 'Delete'))
            remove(x.m);
          else if (x.what === 'metric' && x.as !== 'chosen' && key === ' ') tick(x.m);
          else return false;
          return true;
        }}
      />
      {onAll !== null && (
        <div className={cx(styles['foot'])}>
          <button type="button" className={cx(styles['more'])} data-all-metrics="" onClick={onAll}>
            {tq('metrics.all')}
          </button>
        </div>
      )}
    </Tray>
  );
}

/** A metric: its type, its name, and how it went lately. */
function MetricRow(p: {
  readonly m: Metric;
  readonly as: 'chosen' | 'fits' | 'dim';
  readonly tab: Tab;
  readonly previews: Previews;
  /** The query filters it in another way than the first metric. */
  readonly isOther: boolean;
  /** Of the search, marked in the name. */
  readonly words: string;
  /** Where its name has the part that stays in sight. */
  readonly cut: number | undefined;
  /** Why it doesn't fit. */
  readonly why: string | null;
  readonly queries: Queries;
  /** There is a query that it could stand beside. */
  readonly canTick: boolean;
  readonly onTick: () => void;
  readonly onChoose: () => void;
  readonly onRemove: (() => void) | null;
}): JSX.Element {
  const { m, as, tab, why } = p;
  const read = usePreview(p.previews, chartName(m));
  const chart = p.isOther ? null : read;
  const isChosen = as === 'chosen';
  const about = why ?? chartWords(m, chart, p.isOther);
  const label = { name: m.name, type: typeWords(m.type).name.toLowerCase() };
  const { queries } = p;
  const mine = queries.others.get(m.name) ?? [];
  const last = mine.at(-1);
  const isTicked = last !== undefined;
  const box =
    isChosen || (!p.canTick && !isTicked) ? null : (
      <SmallButton
        tab={tab}
        data-tick=""
        data-quiet=""
        data-on={isTicked ? '' : undefined}
        aria-pressed={isTicked}
        aria-disabled={!isTicked && queries.isFull ? true : undefined}
        aria-label={
          isTicked
            ? tq('query.ticked', {
                name: m.name,
                letters: mine.join(', '),
                last,
              })
            : tq('query.add', { name: m.name })
        }
        data-tip={
          isTicked
            ? tq('query.ticked', {
                name: m.name,
                letters: mine.join(', '),
                last,
              })
            : queries.isFull
              ? tq('query.most')
              : tq('query.add', { name: m.name })
        }
        onClick={p.onTick}
      >
        <Tick state={isTicked ? 'on' : undefined} />
      </SmallButton>
    );
  return (
    <TrayRow
      tab={tab}
      state={isChosen ? 'on' : as === 'dim' ? 'dim' : undefined}
      label={tq(isChosen ? 'metrics.chosen' : 'metrics.row', label)}
      about={about}
      ticked={isChosen}
      onPress={() => {
        if (!isChosen) p.onChoose();
      }}
      tools={
        p.onRemove === null ? (
          (box ?? undefined)
        ) : (
          <SmallButton
            icon="x"
            tab={tab}
            aria-label={tq('metrics.remove', { name: m.name })}
            onClick={p.onRemove}
          />
        )
      }
    >
      {isChosen && queries.letter !== null && (
        <span className={cx(styles['letter'])}>{queries.letter}</span>
      )}
      <TypeIcon type={m.type} />
      <span
        className={cx(styles['name'], styles['twoParts'])}
        data-tip={why === null ? m.name : `${m.name}: ${why}`}
        data-tip-cut={why === null ? '' : undefined}
      >
        <CutName pieces={marked(m.name, p.words)} at={p.cut} />
      </span>
      {/* Its room is there before it is. */}
      {as !== 'dim' && (
        <span className={cx(styles['mini'])} data-type={m.type} data-tip={about} data-mini="">
          {chart?.points != null && <MiniLine points={chart.points} filled />}
        </span>
      )}
    </TrayRow>
  );
}

export function Retry({ onPress }: { readonly onPress: () => void }): JSX.Element {
  return (
    <button type="button" className={cx(styles['link'])} onClick={onPress}>
      {tq('retry')}
    </button>
  );
}

/** A line above a list: what couldn't be read or shown. */
export function Note({
  text,
  onRetry,
}: {
  readonly text: string;
  readonly onRetry?: () => void;
}): JSX.Element {
  return (
    <div className={cx(styles['state'])} role="status">
      <p>
        {text} {onRetry !== undefined && <Retry onPress={onRetry} />}
      </p>
    </div>
  );
}
