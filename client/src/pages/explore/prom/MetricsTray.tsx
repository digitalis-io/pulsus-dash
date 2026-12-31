/**
 * The metrics (T09 §4.9): those that fit the filters and the functions, the most used on boards first; the chosen one on
 * top with what is known of it, then its family.
 */
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { isApiError } from '../../../api/types';
import type { StartPart } from '../../../api/promBrowse';
import { metricsList, unlisted, type MetricsList } from '../../../explore/prom/lists';
import { matchersOf } from '../../../explore/prom/asked';
import { canon } from '../../../explore/prom/facts';
import { chartName, type Metric } from '../../../explore/prom/metrics';
import { findNames, marked, wordsOf } from '../../../explore/prom/names';
import { REST_MS, useNames, useRested } from '../../../explore/prom/reads';
import { STILL_MS, usePreview, useWant, type Previews } from '../../../explore/prom/usePreviews';
import { usePhone } from '../../../explore/query/useNarrow';
import { count, tq, typeWords } from '../../../i18n/messages.promPage';
import { cx } from '../../../kit/cx';
import styles from '../browse/browse.module.css';
import { MiniLine } from '../browse/MiniLine';
import { Tray } from '../browse/Tray';
import { TrayList, type Tab, type TrayItem } from '../browse/TrayList';
import { Marked, SmallButton, Tick, TrayRow, Waiting } from '../browse/TrayRow';
import { atOf, hasMetric, type Browsing, type Queries } from './browsing';
import { chartWords, seriesWords } from './smallChart';
import { TypeIcon } from './TypeIcon';

/** The metrics that fit, for the list and for the tiles below. */
export function useMetricsList(b: Browsing, own: string) {
  const [first] = b.rested;
  const matchers = useMemo(() => matchersOf(first), [first]);
  const narrows = matchers.length > 0 || b.scope.filters.length > 0;
  const names = useNames(b.scope, 'names', matchers, narrows);
  // While others are looked up the ones before stay.
  const under = narrows && !names.isError ? (names.data?.names ?? null) : null;
  // Only before there is a metric: another one may take the place of one that needs a rate, which then goes.
  const need = b.named.length === 0 ? b.need : null;
  const words = b.all === '' ? own : b.all;
  const { metrics, named } = b;
  // More than were read at the start: the source is asked by what is typed.
  const typed = useRested(words.trim(), words.trim() === '');
  // It looks for one word; that all are there is seen to here.
  const [longest = ''] = wordsOf(typed).toSorted((x, y) => y.length - x.length);
  const others = useNames(b.scope, 'names', matchers, b.isCut && typed !== '', longest);
  const isAnswered = typed === words.trim() && !others.isPlaceholderData;
  const found = b.isCut && isAnswered && typed !== '' ? others.data?.names : undefined;
  const isLooking = b.isCut && words.trim() !== '' && found === undefined && !others.isError;
  const list = useMemo(() => {
    const l = metricsList({ metrics, words, named, under, need });
    const has = new Set([...l.chosen, ...l.good, ...l.rest].map((m) => m.name));
    const far = (found ?? []).filter((n) => metrics.listed(n) === null && !has.has(n));
    const more = findNames(
      far.map((n) => unlisted(n, metrics)),
      words,
    );
    if (more.length === 0) return l;
    const good = [...l.good, ...more];
    return { ...l, good, fit: l.fit + more.length };
  }, [metrics, words, named, under, need, found]);
  return {
    list,
    words,
    /** The source is asked for metrics that aren't listed here. */
    isLooking,
    need,
    narrowed: under !== null || need !== null,
    /** The filters have been looked up, or there are none. */
    isKnown: !narrows || under !== null,
    /** Which filters nobody can look up. */
    refused: names.isError ? (isApiError(names.error, 'tooBroad') ? 'broad' : 'failed') : null,
    retry: () => {
      void names.refetch();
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
  readonly start: {
    readonly state: 'reading' | 'failed' | 'there';
    readonly missing: readonly StartPart[];
    readonly retry: () => void;
  };
}

function itemsOf(l: MetricsList, open: boolean, h: number): readonly Item[] {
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
  for (const m of l.good) out.push(row(m, 'fits'));
  if (l.rest.length > 0) out.push({ key: 'rest', height: h, what: 'rest' });
  if (open) for (const m of l.rest) out.push(row(m, 'dim'));
  return out;
}

/** The metrics among some rows that have a small chart: those that don't fit have none. */
const charted = (xs: readonly Item[]): readonly string[] =>
  xs.flatMap((x) => (x.what === 'metric' && x.as !== 'dim' ? [chartName(x.m)] : []));

export function MetricsTray({ b, own, onOwn, shown, start }: MetricsTrayProps): JSX.Element {
  const { list, words, need, narrowed, refused } = shown;
  const h = usePhone() ? 38 : 28;
  const [open, setOpen] = useState(false);
  const items = useMemo(() => itemsOf(list, open, h), [list, open, h]);
  const pinned = useMemo(
    () =>
      list.chosen.flatMap((m): Item[] => [
        { key: m.name, height: h + 1, what: 'metric', m, as: 'chosen' },
        { key: `about ${m.name}`, height: 20, still: true, what: 'about', m },
      ]),
    [list.chosen, h],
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
  const total = b.metrics.list.length;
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
          m.series === null ? '' : seriesWords(m.series),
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
              {open ? tq('metrics.rest.hide') : tq('metrics.rest', { n: count(list.rest.length) })}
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

  const enterFirst = () => {
    const m = list.good[0] ?? list.rest[0];
    if (m !== undefined) choose(m);
  };
  const empty =
    start.state === 'reading' || shown.isLooking ? (
      <Waiting />
    ) : start.state === 'failed' ? (
      <div className={cx(styles['state'])} role="status">
        <p>{tq('metrics.failed')}</p>
        <Retry onPress={start.retry} />
      </div>
    ) : total === 0 ? (
      <p className={cx(styles['state'])}>{tq('metrics.empty')}</p>
    ) : list.chosen.length > 0 ? null : (
      <p className={cx(styles['state'])}>
        {words === '' ? tq('metrics.none.all') : tq('metrics.none', { words })}
      </p>
    );
  const note =
    refused === null ? (
      start.missing.includes('types') ? (
        <Note text={tq('metrics.types')} onRetry={start.retry} />
      ) : b.isCut && words === '' ? (
        <Note text={tq('metrics.cut', { n: count(total) })} />
      ) : null
    ) : // Of use only while a metric is still looked for.
    refused === 'broad' && list.chosen.length > 0 && words === '' ? null : refused === 'broad' ? (
      <Note text={tq('metrics.broad')} />
    ) : (
      <Note text={tq('metrics.names')} onRetry={shown.retry} />
    );
  const isAll = !narrowed && words === '';
  return (
    <Tray
      kind="metric"
      title={<span>{tq('metrics')}</span>}
      name={tq('metrics')}
      count={
        total === 0
          ? null
          : isAll
            ? count(total)
            : tq('of', { n: count(list.fit), all: count(total) })
      }
      search={{
        value: own,
        onChange: onOwn,
        label: tq('metrics.find'),
        placeholder: tq('words'),
        isDisabled: b.all !== '',
        onEnter: enterFirst,
      }}
      above={note}
    >
      <TrayList
        id="metric"
        label={tq('metrics')}
        pinned={pinned}
        items={items}
        about={words}
        row={row}
        onSight={onSight}
        empty={empty}
        onKey={(x, key) => {
          if (x.what === 'metric' && x.as === 'chosen' && (key === ' ' || key === 'Delete'))
            remove(x.m);
          else if (x.what === 'metric' && x.as !== 'chosen' && key === ' ') tick(x.m);
          else return false;
          return true;
        }}
      />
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
        className={cx(styles['name'])}
        data-tip={why === null ? m.name : `${m.name}: ${why}`}
        data-tip-cut={why === null ? '' : undefined}
      >
        <Marked pieces={marked(m.name, p.words)} />
      </span>
      {/* Its room is there before it is. */}
      {as !== 'dim' && (
        <span className={cx(styles['mini'])} data-type={m.type} data-tip={about} data-mini="">
          {chart?.points != null && <MiniLine points={chart.points} />}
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
