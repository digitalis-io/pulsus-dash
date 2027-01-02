/**
 * Several queries in one chart (SRF-030), and an earlier time beside the present (T09 §4.9). Pure. The first query keeps the
 * keys of its series, the others and all of an earlier time get theirs XOR a constant, so that the same labels are lines of
 * their own; each has a colour of its own while there are any, and one of an earlier time that of the line it belongs to.
 */
import type { Completeness } from '../../data/decode';
import type { SeriesFrame } from '../../data/frames';
import { canonicalJson } from '../../boards/spec';
import type { AxisSpec, FieldFormats, LineStyle, SeriesStyle, VisSpec } from '../../engine/api';
import { MAX_SERIES } from '../../engine/canvas2d/limits';
import { seriesColourOf } from '../../engine/canvas2d/seriesColour';
import type { Unit } from '../../i18n/format';
import { LETTERS } from '../../state/promParams';
import type { ExploreResult, VisKind } from '../../vis/autovis';
import { framePlan, scalarSeries, type FramePlan } from '../../vis/framePlan';
import { seriesDisplayName } from '../../vis/legendFormat';
import { settleColours, type Coloured } from '../../vis/settleColours';
import { drawnOrder, isSide, rangeStyles, sideAlone } from '../../vis/madeUp';
import { styleOf } from '../../vis/style';
import type { PanelUnits } from '../../vis/units';
import { seriesRows, shortNames } from '../seriesRows';
import { reading } from './asked';

/** One query's answer. */
export interface Answer {
  /** Its place among the queries. */
  readonly at: number;
  readonly letter: string;
  readonly text: string;
  readonly result: ExploreResult;
  readonly units: PanelUnits;
}

export interface Line {
  readonly at: number;
  readonly letter: string;
  /** The key that its own query's answer has it under. */
  readonly raw: string;
}

export interface Merged {
  readonly result: Extract<ExploreResult, { kind: 'series' }>;
  readonly lines: ReadonlyMap<string, Line>;
  /** What a line is called where there is little room. */
  readonly short: ReadonlyMap<string, string>;
  /** 0..7 by key. A query that comes later changes none of those before it. */
  readonly colours: ReadonlyMap<string, number>;
  readonly unitOf: (key: string) => Unit;
  /** Of each query with lines, in their order. */
  readonly measures: readonly (Measure & { readonly at: number })[];
}

/** What a query's numbers are, as far as anybody knows. */
export interface Measure {
  readonly unit: Unit;
  readonly metric: string;
}

const GOLDEN: readonly [number, number] = [0x9e3779b9, 0x7f4a7c15];
const EARLIER = 7;

/** `key` as the one of the query with this letter; twice gives it back. */
export const keyOf = (letter: string, key: string): string => masked(LETTERS.indexOf(letter), key);

function masked(nth: number, key: string): string {
  if (nth <= 0 || !/^[0-9a-f]{16}$/.test(key)) return key;
  const half = (from: number, by: number) =>
    ((parseInt(key.slice(from, from + 8), 16) ^ Math.imul(by, 2 * nth + 1)) >>> 0)
      .toString(16)
      .padStart(8, '0');
  return half(0, GOLDEN[0]) + half(8, GOLDEN[1]);
}
/** The key of a line of an earlier time. */
export const earlierKey = (key: string): string => masked(EARLIER, key);

/** The metrics of a query, else its text. */
export function nameOf(text: string): string {
  const all = reading(text).selectors.flatMap((s) => (s.metric === null ? [] : [s.metric]));
  return all.length === 0 ? text.trim() : [...new Set(all)].join(' / ');
}

export const seriesOf = (r: ExploreResult): readonly SeriesFrame[] =>
  r.kind === 'series' ? r.series : r.kind === 'scalar' ? [scalarSeries(r.scalar)] : [];

/** `all`, each that had a colour before with it. */
export const keptOn = (
  all: readonly Coloured[],
  kept: ReadonlyMap<string, number>,
): readonly Coloured[] =>
  kept.size === 0
    ? all
    : all.map(({ key, labels, colourIndex: own }) => {
        const colourIndex = own ?? kept.get(key);
        return { key, labels, ...(colourIndex === undefined ? {} : { colourIndex }) };
      });

/** The colours of all, those of each query before the next one's, also of those that aren't drawn just now. */
function coloursOf(
  all: readonly (readonly Coloured[])[],
  kept: ReadonlyMap<string, number>,
): Map<string, number> {
  const out = new Map<string, number>();
  const before: Coloured[] = [];
  for (const mine of all) {
    const settled = settleColours([...before, ...keptOn(mine, kept)]);
    for (const { key, labels } of mine) {
      const colourIndex = settled.get(key) ?? 0;
      if (!out.has(key)) before.push({ key, labels, colourIndex });
      out.set(key, colourIndex);
    }
  }
  return out;
}

const NO_COLOURS: ReadonlyMap<string, number> = new Map();

/**
 * The answers as one; null when none of them has lines. A text for an answer has none. `hidden`: these keep their colours.
 * `kept`: the colours that lines had before.
 */
export function mergeAnswers(
  answers: readonly Answer[],
  hidden: readonly Pick<Answer, 'letter' | 'result'>[] = [],
  kept: ReadonlyMap<string, number> = NO_COLOURS,
): Merged | null {
  const drawn = answers.filter((a) => a.result.kind !== 'string');
  const [first] = drawn;
  if (first === undefined) return null;
  const lines = new Map<string, Line>();
  const short = new Map<string, string>();
  const units = new Map<string, Unit>();
  const each = drawn.map((a) => {
    const { letter } = a;
    const shorts = new Map(
      shortNames(seriesRows(a.result), a.result).map((r) => [r.key, r.short] as const),
    );
    return seriesOf(a.result).map((s): SeriesFrame => {
      const key = keyOf(letter, s.key);
      lines.set(key, { at: a.at, letter, raw: s.key });
      units.set(key, a.units.value);
      short.set(key, `${letter} · ${s.name ?? shorts.get(s.key) ?? nameOf(a.text)}`);
      const whole =
        s.name === undefined && Object.keys(s.labels).length === 0
          ? nameOf(a.text)
          : seriesDisplayName(s, null);
      return {
        ...s,
        key,
        name: `${letter} · ${whole}`,
        // The sides of a range have one colour, that of their query.
        ...(isSide(s.key) ? { colourIndex: LETTERS.indexOf(letter) } : {}),
      };
    });
  });
  const taken = [
    ...drawn.map((a, i) => ({ letter: a.letter, lines: each[i] ?? [] })),
    ...hidden.map(({ letter, result }) => ({
      letter,
      lines: seriesOf(result).map((s) => ({ ...s, key: keyOf(letter, s.key) })),
    })),
  ].sort((x, y) => (x.letter < y.letter ? -1 : 1));
  const results = drawn.map((a) => a.result);
  const ranged = results.find((r) => r.kind === 'series' && r.source === 'range');
  const read = results.flatMap((r) =>
    r.kind === 'series' && r.asOfMs !== undefined ? [r.asOfMs] : [],
  );
  const completeness: Completeness = {
    ...first.result.completeness,
    truncated: results.some((r) => r.completeness.truncated),
    warnings: [...new Set(results.flatMap((r) => r.completeness.warnings))],
    infos: [...new Set(results.flatMap((r) => r.completeness.infos))],
  };
  return {
    result: {
      kind: 'series',
      source: ranged === undefined ? 'instant' : 'range',
      series: each.flat(),
      stepMs: ranged?.kind === 'series' ? ranged.stepMs : null,
      ...(read[0] === undefined ? {} : { asOfMs: read[0] }),
      completeness,
    },
    lines,
    short,
    colours: coloursOf(
      taken.map((x) => x.lines),
      kept,
    ),
    unitOf: (key) => units.get(key) ?? { kind: 'none' },
    measures: drawn.map((a) => ({ at: a.at, unit: a.units.value, metric: nameOf(a.text) })),
  };
}

const PLAIN: Unit = { kind: 'none' };
const isSame = (a: Unit, b: Unit): boolean => canonicalJson(a) === canonicalJson(b);
/** Two words in common at the beginning. */
const isFamily = (a: string, b: string): boolean => {
  const [x, y] = [a.split('_'), b.split('_')];
  return x.length > 2 && y.length > 2 && x[0] === y[0] && x[1] === y[1];
};

export interface Scales {
  /** Of the axis on the left, and of everything when all is alike. */
  readonly left: Unit;
  /** Null: one axis. A plain number where what stands on it is in several units. */
  readonly right: Unit | null;
  /** Of each measure, whether it stands on the right. */
  readonly onRight: readonly boolean[];
  /** All of them are in one unit. */
  readonly isOne: boolean;
}

/**
 * On which axis the numbers of each query stand: those in another unit than the first one's on the right. Where nobody knows
 * the unit of one of two metrics of a family, they stay on one axis: apart, the smaller could look the larger. Bars
 * have one axis for all.
 */
export function scalesOf(all: readonly Measure[], kind: VisKind = 'line'): Scales {
  const [first] = all;
  const left = first?.unit ?? PLAIN;
  const onRight = all.map(
    (m) =>
      kind !== 'bars' &&
      first !== undefined &&
      !isSame(m.unit, left) &&
      !((m.unit.kind === 'none' || left.kind === 'none') && isFamily(m.metric, first.metric)),
  );
  const [one, ...more] = all.filter((_, i) => onRight[i]).map((m) => m.unit);
  return {
    left,
    right: one === undefined ? null : more.every((u) => isSame(u, one)) ? one : PLAIN,
    onRight,
    isOne: all.every((m) => isSame(m.unit, left)),
  };
}

/** The highest of the last values of these lines; null: they have none. */
export function highestLast(series: readonly SeriesFrame[]): number | null {
  let out: number | null = null;
  for (const s of series) {
    const last = s.values.findLast((v) => !Number.isNaN(v));
    if (last !== undefined && Number.isFinite(last) && (out === null || last > out)) out = last;
  }
  return out;
}

const formatsOf = (m: Merged): FieldFormats =>
  Object.fromEntries(
    m.result.series.map((s) => [s.key, { unit: m.unitOf(s.key), decimals: null, noValue: null }]),
  );

/** The chart of several queries. */
export function mergedPlan(
  vis: VisKind,
  m: Merged,
  o: Omit<Parameters<typeof framePlan>[2], 'units'>,
): { readonly plan: FramePlan; readonly formats: FieldFormats | null; readonly scales: Scales } {
  const scales = scalesOf(m.measures, vis);
  const right = new Set(m.measures.filter((_, i) => scales.onRight[i]).map((x) => x.at));
  const plan = framePlan(vis, m.result, {
    ...o,
    units: { value: scales.isOne || vis === 'line' ? scales.left : PLAIN, count: PLAIN },
  });
  const formats = scales.isOne ? null : formatsOf(m);
  if (plan.data === null) return { plan, formats, scales };
  const { spec } = plan;
  if (spec.kind === 'bars')
    return {
      plan: { ...plan, spec: { ...spec, colours: Object.fromEntries(m.colours) } },
      formats,
      scales,
    };
  // Each tile in its own unit, as on a board.
  if (spec.kind === 'stat' && formats !== null)
    return { plan: { ...plan, spec: { ...spec, fieldFormat: formats } }, formats, scales };
  if (spec.kind !== 'line') return { plan, formats, scales };
  const seriesStyle: Record<string, SeriesStyle> = {};
  for (const [key, colour] of m.colours) {
    const isRight = right.has(m.lines.get(key)?.at ?? -1);
    seriesStyle[key] = { colour, ...(isRight ? { axis: 'right' as const } : {}) };
  }
  const axes: readonly AxisSpec[] | null =
    scales.right === null
      ? null
      : [
          { side: 'left', unit: scales.left },
          { side: 'right', unit: scales.right },
        ];
  return {
    plan: {
      ...plan,
      spec: {
        ...spec,
        seriesStyle,
        ...(axes === null ? {} : { axes }),
        ...(formats === null ? {} : { fieldFormat: formats }),
      },
    },
    formats,
    scales,
  };
}

/** `plan` with the sides of each range drawn as a band and a line in it. `ranges`: the keys of each. */
export function withRanges(plan: FramePlan, ranges: readonly (readonly string[])[]): FramePlan {
  if (plan.data === null || plan.data.kind !== 'series') return plan;
  if (plan.spec.kind !== 'line' || ranges.length === 0) return plan;
  const { spec } = plan;
  const styles = ranges.map((keys) => {
    const { colour, axis } = spec.seriesStyle?.[keys[0] ?? ''] ?? {};
    return rangeStyles(styleOf(spec), keys, {
      ...(colour === undefined ? {} : { colour }),
      ...(axis === undefined ? {} : { axis }),
    });
  });
  const all = Object.assign({}, spec.seriesStyle, ...styles) as Record<string, SeriesStyle>;
  const [one, ...more] = plan.data.series;
  const seriesStyle = one !== undefined && more.length === 0 ? sideAlone(all, one.key) : all;
  const data = { ...plan.data, series: drawnOrder(plan.data.series, ranges) };
  return { ...plan, spec: { ...spec, seriesStyle }, data };
}

/** A thin dashed stroke with nothing under it. */
const DASHED: LineStyle = Object.freeze({
  fill: null,
  stack: null,
  dash: [5, 4] as const,
  width: 1.25,
});

export interface Earlier {
  /** How much earlier, as it is written: `1d`. */
  readonly cmp: string;
  readonly agoMs: number;
  /** The answers for then, under the keys of the lines now. */
  readonly series: readonly SeriesFrame[];
}

/** `s` moved on by `ms`, onto the times of the lines now where there are any: a step need not go into the time between. */
function movedOn(s: SeriesFrame, ms: number, grid: Float64Array | undefined): SeriesFrame {
  const [t0, t1] = [grid?.[0], grid?.[1]];
  const step = t0 === undefined || t1 === undefined ? 0 : t1 - t0;
  const timestamps = s.timestamps.map((t) =>
    t0 === undefined || step <= 0 ? t + ms : t0 + Math.round((t + ms - t0) / step) * step,
  );
  // The last lines of a finer step, while the next are read: several of them come onto one time, which has the last.
  const isOwn = (_: number, i: number): boolean => timestamps[i] !== timestamps[i + 1];
  if (timestamps.every(isOwn)) return { ...s, timestamps };
  return { ...s, timestamps: timestamps.filter(isOwn), values: s.values.filter(isOwn) };
}

const hasValue = (s: SeriesFrame): boolean => s.values.some((v) => !Number.isNaN(v));

/** How many of the lines `now` had no value then, and how many of then aren't there now. */
export function coverageOf(
  now: readonly SeriesFrame[],
  then: readonly SeriesFrame[],
): { readonly without: number; readonly gone: number } {
  const [a, b] = [new Set(now.map((s) => s.key)), new Set(then.filter(hasValue).map((s) => s.key))];
  return {
    without: [...a].filter((k) => !b.has(k)).length,
    gone: [...b].filter((k) => !a.has(k)).length,
  };
}

/**
 * `plan` with the lines of an earlier time, each dashed in the colour and on the axis of the line with the same labels now.
 * Those that no line now belongs to are left out.
 */
export function withEarlier(plan: FramePlan, e: Earlier, suffix: string): FramePlan {
  if (plan.data === null || plan.data.kind !== 'series' || plan.spec.kind !== 'line') return plan;
  const { spec } = plan;
  const now = new Map(plan.data.series.map((s) => [s.key, s]));
  const styles: Record<string, SeriesStyle> = { ...spec.seriesStyle };
  const formats: Record<string, FieldFormats[string]> = { ...spec.fieldFormat };
  const has = new Set<string>();
  const added: SeriesFrame[] = [];
  for (const s of e.series) {
    const base = now.get(s.key);
    if (base === undefined || has.has(s.key) || !hasValue(s)) continue;
    has.add(s.key);
    if (now.size + added.length >= MAX_SERIES) continue;
    const key = earlierKey(s.key);
    const whole =
      base.name ?? (Object.keys(base.labels).length === 0 ? '' : seriesDisplayName(base, null));
    styles[key] = { ...styles[s.key], colour: seriesColourOf(spec, base), own: DASHED };
    const format = formats[s.key];
    if (format !== undefined) formats[key] = format;
    added.push({
      ...movedOn(s, e.agoMs, base.timestamps),
      key,
      name: whole === '' ? suffix : `${whole} · ${suffix}`,
    });
  }
  if (added.length === 0) return plan;
  const out: VisSpec = {
    ...spec,
    seriesStyle: styles,
    ...(spec.fieldFormat === undefined ? {} : { fieldFormat: formats }),
  };
  return {
    notice: null,
    spec: out,
    data: { ...plan.data, series: [...plan.data.series, ...added] },
  };
}

/**
 * `plan` with a tooltip about the one line, bar or bucket under the pointer (T27-016), a line and its own of an earlier
 * time together. Of a range it has all sides, as they stand; `range`: of how many series it is, null where there is none.
 */
export function withOneInTooltip(plan: FramePlan, range: string | null = null): FramePlan {
  if (plan.data === null) return plan;
  const { spec, data } = plan;
  if (spec.kind !== 'line' && spec.kind !== 'bars' && spec.kind !== 'heatmap') return plan;
  if (range !== null && spec.kind === 'line')
    return { ...plan, spec: { ...spec, tooltip: { mode: 'all', sort: 'desc', of: range } } };
  const keys = new Set(data.kind === 'series' ? data.series.map((s) => s.key) : []);
  const pairs = [...keys].flatMap((k) => {
    const other = earlierKey(k);
    return other !== k && keys.has(other) ? [[k, other] as const] : [];
  });
  return {
    ...plan,
    spec: {
      ...spec,
      tooltip: {
        mode: 'single',
        sort: 'desc',
        ...(pairs.length === 0 ? {} : { pairs: Object.fromEntries(pairs) }),
      },
    },
  };
}

/** The kinds of chart that a line at a limit can be drawn on. */
export const takesLimit = (kind: string | null): boolean => kind === 'line' || kind === 'bars';

/** `plan` with a line at `value`, said in the unit of the axis on the left. */
export function withLimit(plan: FramePlan, value: number, label: string): FramePlan {
  if (plan.data === null) return plan;
  const { spec } = plan;
  if (spec.kind !== 'line' && spec.kind !== 'bars') return plan;
  return { ...plan, spec: { ...spec, thresholds: [{ value, state: 'degraded', label }] } };
}
