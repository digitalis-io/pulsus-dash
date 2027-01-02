/**
 * What the tooltip's Single mode says of its one series (T27-016): its name where the labels don't say it, and its labels,
 * those that tell it from the other series of the chart first.
 */
import { seriesName } from '../data/frames';
import type { FrameData, HoverRow } from '../engine/api';
import { t } from '../i18n/t';
import { cutMiddle, inOrder, METRIC, shownValues, type Shown } from '../vis/labelOrder';

export interface DetailLabel {
  /** The label's own name, which `name` is but for the metric. */
  readonly key: string;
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
  readonly shown: Shown;
}

const NONE: Facts = { labels: new Map(), differ: new Set(), shown: (_, value) => value };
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
    shown: shownValues(series.map((s) => s.labels)),
    differ: new Set(
      [...names].filter((n) => series.some((s) => (s.labels[n] ?? '') !== (first[n] ?? ''))),
    ),
  };
  factsOf.set(data, out);
  return out;
}

const SEP = ' · ';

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

export function seriesDetail(data: FrameData | null, row: HoverRow): SeriesDetail {
  const { labels: all, differ, shown } = facts(data);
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
  const listed = inOrder(labels, isMetricHead ? names.filter((n) => n !== METRIC) : names, shown);
  const ofKind = (long: boolean, own: boolean): DetailLabel[] =>
    listed
      .filter((l) => l.isLong === long && isOwn(l.name) === own)
      .map(({ name, value }) => ({
        key: name,
        name: name === METRIC ? t('chart.tooltip.metric') : name,
        value,
        isOwn: own,
      }));
  return {
    head: cutMiddle(head),
    // What tells it from the others, then what all share; the long ones after both.
    labels: [
      ...ofKind(false, true),
      ...ofKind(false, false),
      ...ofKind(true, true),
      ...ofKind(true, false),
    ],
  };
}

/** When the line of another time is: `1d earlier`, or now. */
export function otherTime(data: FrameData | null, row: HoverRow): string {
  const labels = facts(data).labels.get(row.key) ?? {};
  const after = around(row.name, labels)?.[1] ?? row.name.split(SEP).slice(1).pop() ?? '';
  return after === '' ? t('chart.tooltip.now') : after;
}

/** The most labels listed. */
export const MOST_LABELS = 14;
