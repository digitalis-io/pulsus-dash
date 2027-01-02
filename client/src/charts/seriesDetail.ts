/**
 * What the tooltip's Single mode says of its one series (T27-016): its name where the labels don't say it, and its labels,
 * those that tell it from the other series of the chart first.
 */
import { seriesName } from '../data/frames';
import type { FrameData, HoverRow, PlotRect } from '../engine/api';
import { t } from '../i18n/t';
import { space } from '../styles/tokens';

export interface DetailLabel {
  readonly name: string;
  readonly value: string;
  /** It tells the series from the others, or there is nothing that does. */
  readonly isOwn: boolean;
}

export interface SeriesDetail {
  /** The query's letter, the metric where the series have several, how much earlier, or the legend's name; '' for none. */
  readonly head: string;
  readonly labels: readonly DetailLabel[];
}

type Labels = Readonly<Record<string, string>>;

interface Facts {
  readonly labels: ReadonlyMap<string, Labels>;
  /** The labels that aren't the same everywhere. */
  readonly differ: ReadonlySet<string>;
}

const NONE: Facts = { labels: new Map(), differ: new Set() };
/** Once for each data: the pointer asks at every move. */
const factsOf = new WeakMap<FrameData, Facts>();

function facts(data: FrameData | null): Facts {
  if (data?.kind !== 'series') return NONE;
  const known = factsOf.get(data);
  if (known !== undefined) return known;
  const { series } = data;
  const names = new Set(series.flatMap((s) => Object.keys(s.labels)));
  const first = series[0]?.labels ?? {};
  const out: Facts = {
    labels: new Map(series.map((s) => [s.key, s.labels])),
    differ: new Set(
      [...names].filter((n) => series.some((s) => (s.labels[n] ?? '') !== (first[n] ?? ''))),
    ),
  };
  factsOf.set(data, out);
  return out;
}

const SEP = ' · ';
const METRIC = '__name__';

/** The name round the label set, as `A` and `1d earlier` in `A · {k="v"} · 1d earlier`; null: it isn't made of it. */
function around(name: string, labels: Labels): readonly [string, string] | null {
  const whole = seriesName(labels);
  const at = name.indexOf(whole);
  if (at < 0) return null;
  const before = name.slice(0, at);
  const after = name.slice(at + whole.length);
  return [
    before.endsWith(SEP) ? before.slice(0, -SEP.length) : before,
    after.startsWith(SEP) ? after.slice(SEP.length) : after,
  ];
}

const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function seriesDetail(data: FrameData | null, row: HoverRow): SeriesDetail {
  const { labels: all, differ } = facts(data);
  const labels = all.get(row.key) ?? {};
  const names = Object.keys(labels).filter((n) => labels[n] !== '');
  // Without labels, or not a series (a heatmap's bucket): its name says it all.
  if (names.length === 0) return { head: row.name, labels: [] };
  const isOwn = (n: string): boolean => differ.size === 0 || differ.has(n);
  const metric = labels[METRIC] ?? '';
  const parts = around(row.name, labels);
  const isMetricHead = parts !== null && (parts[0] !== '' || differ.has(METRIC));
  const head =
    parts === null
      ? row.name
      : [parts[0], isMetricHead ? metric : '', parts[1]].filter((x) => x !== '').join(SEP);
  const listed = names
    .filter((n) => n !== METRIC)
    .sort(byName)
    .map((n) => ({ name: n, value: labels[n] ?? '', isOwn: isOwn(n) }));
  const named =
    metric === '' || isMetricHead
      ? []
      : [{ name: t('chart.tooltip.metric'), value: metric, isOwn: isOwn(METRIC) }];
  const every = [...named, ...listed];
  return { head, labels: [...every.filter((l) => l.isOwn), ...every.filter((l) => !l.isOwn)] };
}

/** When the line of another time is: `1d earlier`, or now. */
export function otherTime(data: FrameData | null, row: HoverRow): string {
  const labels = facts(data).labels.get(row.key) ?? {};
  const after = around(row.name, labels)?.[1] ?? row.name.split(SEP).slice(1).pop() ?? '';
  return after === '' ? t('chart.tooltip.now') : after;
}

/** The time labels' band under the plot, which a card below it leaves free (`ChartFrame`), CSS px. */
const FOOT = 26;

/** The height a card has over or under the plot, whichever is more, CSS px. */
export function roomAround(host: HTMLElement | null, plot: PlotRect | null): number {
  if (host === null || plot === null) return Infinity;
  const top = host.getBoundingClientRect().top + plot.y;
  return Math.max(top, globalThis.innerHeight - top - plot.height - FOOT) - 2 * space['2'];
}

/** The most and the fewest labels listed; a line, and the card without labels, CSS px. */
const MOST = 12;
const FEWEST = 3;
const LINE = 17;
const REST = 74;

/** How many labels a card `height` px high has room for, with `more` lines beside them. */
export const labelsThatFit = (height: number, more: number): number =>
  Math.max(FEWEST, Math.min(MOST, Math.floor((height - REST) / LINE) - more));

const VALUE_MAX = 56;
const VALUE_START = 28;

/** A long value without its middle: the ends are what tells paths and ids apart. */
export function cutMiddle(value: string): string {
  const all = Array.from(value);
  if (all.length <= VALUE_MAX) return value;
  return `${all.slice(0, VALUE_START).join('')}…${all.slice(VALUE_START + 1 - VALUE_MAX).join('')}`;
}
