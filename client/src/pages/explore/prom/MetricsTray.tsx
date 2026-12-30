/**
 * The metrics (T09 §4.9): those that fit the filters and the functions, the most used on boards first; the chosen one on
 * top with what is known of it, then its family.
 */
import { useMemo, useState, type JSX } from 'react';
import { isApiError } from '../../../api/types';
import type { StartPart } from '../../../api/promBrowse';
import { metricsList, unlisted, type MetricsList } from '../../../explore/prom/lists';
import { matchersOf } from '../../../explore/prom/asked';
import type { Metric } from '../../../explore/prom/metrics';
import { findNames, marked, wordsOf } from '../../../explore/prom/names';
import { useNames, useRested } from '../../../explore/prom/reads';
import { usePhone } from '../../../explore/query/useNarrow';
import { count, tq, typeWords } from '../../../i18n/messages.promPage';
import { cx } from '../../../kit/cx';
import styles from '../browse/browse.module.css';
import { Tray } from '../browse/Tray';
import { TrayList, type Tab, type TrayItem } from '../browse/TrayList';
import { Marked, SmallButton, TrayRow, Waiting } from '../browse/TrayRow';
import { atOf, hasMetric, type Browsing } from './browsing';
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

const seriesWords = (n: number) =>
  n === 1 ? tq('metrics.series.one') : tq('metrics.series', { n: count(n) });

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
  const choose = (m: Metric) => {
    b.press({ do: 'metric', name: m.name, ...atOf(b.at) });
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
        const type = typeWords(m.type).name;
        const label = { name: m.name, type: type.toLowerCase() };
        return (
          <TrayRow
            tab={tab}
            state={as === 'chosen' ? 'on' : as === 'dim' ? 'dim' : undefined}
            label={tq(as === 'chosen' ? 'metrics.chosen' : 'metrics.row', label)}
            ticked={as === 'chosen'}
            onPress={() => {
              if (as !== 'chosen') choose(m);
            }}
            tools={
              as === 'chosen' && list.chosen.length === 1 ? (
                <SmallButton
                  icon="x"
                  tab={tab}
                  aria-label={tq('metrics.remove', { name: m.name })}
                  onClick={() => {
                    remove(m);
                  }}
                />
              ) : undefined
            }
          >
            <TypeIcon type={m.type} />
            <span
              className={cx(styles['name'])}
              data-tip={as === 'dim' ? `${m.name}: ${why(m)}` : m.name}
              data-tip-cut={as === 'dim' ? undefined : ''}
            >
              <Marked pieces={marked(m.name, words)} />
            </span>
            {m.series !== null && (
              <span className={cx(styles['number'])} data-tip={tq('metrics.series.tip')}>
                {count(m.series)}
              </span>
            )}
          </TrayRow>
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
        empty={empty}
        onKey={(x, key) => {
          if (x.what === 'metric' && x.as === 'chosen' && (key === ' ' || key === 'Delete'))
            remove(x.m);
          else if (x.what === 'metric' && x.as !== 'chosen' && key === ' ') choose(x.m);
          else return false;
          return true;
        }}
      />
    </Tray>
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
