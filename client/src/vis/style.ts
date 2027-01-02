/**
 * Line styles (T27 §4.2, §5; #405, T27 I-1): the panel's style options resolved to one `LineStyle`,
 * and the stacks (T27-004) built from it. The engine's `dash-scene::style` is the same algorithm
 * on the same fixtures (`engine/fixtures/style-stack.json`, T27-010): both stack in f64, in legend
 * order per group, on the union of the group's sample times.
 *
 * I-1 resolves the fill (T27-003) and the stack (T27-004); I-2 (#406) the draw style, width, dash,
 * points, negative-Y (T27-005: the values are negated before they stack, the raw values kept for
 * the tooltips) and the bar (T27-001; their geometry is `vis/drawStyle.ts`); I-3 (#407) the
 * interpolation, nulls and break-above (T27-002; `vis/interpolation.ts`: `zero` before the values
 * are negated and stacked, `connect` and the break-above on the series as drawn). The axis lands
 * with #408.
 */
import { overStyle } from './overStyle';
import type { LineStyleOptions, VisOptions } from '../api/types';
import type { SeriesFrame } from '../data/frames';
import type {
  DashStyle,
  FillStyle,
  LineStyle,
  NullsStyle,
  StackStyle,
  Unit,
  VisSpec,
} from '../engine/api';
import type { ExploreResult } from './autovis';
import { size } from '../styles/tokens';
import { DEFAULT_BAR, DEFAULT_DASH, DEFAULT_POINT_SIZE, negatedSeries } from './drawStyle';
import {
  gapAboveOf,
  interpolationOf,
  missingData,
  missingKey,
  nullsOf,
  transformsMissing,
  zeroNulls,
} from './interpolation';

/** The stack group of a series without `stackGroup` (T27 §6). */
export const DEFAULT_STACK_GROUP = 'A';

/** The style of a spec with no style: the ADR-0036 picture, no stack, no points. */
export const AUTO_STYLE: LineStyle = Object.freeze({ fill: 'auto', stack: null });

/**
 * The style of a board line panel with no style option (T27 §6): the ADR-0036 picture with the
 * board's default points, `auto` (#406).
 */
export const BOARD_STYLE: LineStyle = Object.freeze({ fill: 'auto', stack: null, points: 'auto' });

/** `nulls` `zero` (T27-002): the default of a LogQL count of log lines (owner decision 2026-12-01). */
export const ZERO_NULLS: NullsStyle = Object.freeze({ mode: 'zero' });

/** Explore's line of a LogQL count of log lines: the ADR-0036 picture, a missing step drawn as 0. */
export const COUNT_STYLE: LineStyle = Object.freeze({ ...AUTO_STYLE, nulls: ZERO_NULLS });

/** The fill of the options (T27-003): absent `fillOpacity` = auto; `gradientMode` absent = none. */
function fillOf(o: VisOptions | undefined): FillStyle {
  if (o?.fillOpacity === undefined) return 'auto';
  return { opacity: o.fillOpacity, gradient: o.gradientMode ?? 'none' };
}

/** The stack of the options (T27-004): `none` or absent on a line = no stack. */
function stackOf(o: VisOptions | undefined): StackStyle | null {
  const mode = o?.stack;
  if (mode === undefined || mode === 'none') return null;
  return { mode, group: o?.stackGroup ?? DEFAULT_STACK_GROUP };
}

/** The stroke pattern of the options (T27-001): `dash` takes its `[on, off]` (default [8, 4]). */
function dashOf(o: VisOptions | undefined): DashStyle {
  switch (o?.lineStyle) {
    case 'dash': {
      const on = o.dash?.[0];
      const off = o.dash?.[1];
      return on !== undefined && off !== undefined ? [on, off] : DEFAULT_DASH;
    }
    case 'dot':
      return 'dot';
    default:
      return null;
  }
}

/** The missing-value handling of the options (T27-002); null for the default, `gap`. */
function nullsStyleOf(o: VisOptions | undefined): NullsStyle | null {
  switch (o?.nulls) {
    case 'zero':
      return { mode: 'zero' };
    case 'connect':
      return { mode: 'connect', belowMs: o.connectBelowMs ?? null };
    default:
      return null;
  }
}

/**
 * The draw members of the options (T27-001, T27-005), each only when its key is set; `points`
 * always (its board default is `auto`, T27 §6); and the interpolation members (T27-002, #407),
 * each only when it is not its default.
 */
function drawMembersOf(
  o: VisOptions | undefined,
  defaultNulls: NullsStyle | null,
): Omit<LineStyle, 'fill' | 'stack'> {
  const bar =
    o?.barWidth === undefined && o?.barAlignment === undefined
      ? undefined
      : { width: o.barWidth ?? DEFAULT_BAR.width, align: o.barAlignment ?? DEFAULT_BAR.align };
  const dash = dashOf(o);
  const nulls = o?.nulls === undefined ? defaultNulls : nullsStyleOf(o);
  const interpolation = o?.lineInterpolation;
  return {
    points: o?.showPoints ?? 'auto',
    ...(o?.drawStyle === undefined ? {} : { draw: o.drawStyle }),
    ...(o?.lineWidth === undefined ? {} : { width: o.lineWidth }),
    ...(dash === null ? {} : { dash }),
    ...(o?.pointSize === undefined ? {} : { pointSize: o.pointSize }),
    ...(o?.transform === 'negativeY' ? { negateY: true } : {}),
    ...(bar === undefined ? {} : { bar }),
    ...(interpolation === undefined || interpolation === 'linear' ? {} : { interpolation }),
    ...(nulls === null ? {} : { nulls }),
    ...(o?.gapAboveMs === undefined ? {} : { gapAboveMs: o.gapAboveMs }),
  };
}

/**
 * The panel-level style of a line panel's (valid) options: the fill and stack (#405), and the
 * draw members (#406), with the board's `showPoints` default, `auto`. `defaultNulls` is the
 * missing-value handling when the options set no `nulls` (null: `gap`); a LogQL count of log lines
 * passes `zero` (T27-002, owner decision 2026-12-01). An explicit `nulls` always wins.
 */
export function resolveStyle(
  o: VisOptions | undefined,
  defaultNulls: NullsStyle | null = null,
): LineStyle {
  const s: LineStyle = { fill: fillOf(o), stack: stackOf(o), ...drawMembersOf(o, defaultNulls) };
  const plain = s.fill === 'auto' && s.stack === null && Object.keys(s).length === 3;
  return plain && s.points === 'auto' ? BOARD_STYLE : s;
}

/**
 * A line's missing-data default from its answer (T27-002, plan #411 §4.2): `zero` for a LogQL
 * count of log lines, else `gap`. The renderer (`withStyle`), a series' own style (#565) and the
 * editor's Missing data read this one rule; a stored `nulls` always wins over it.
 */
export function implicitNulls(r: ExploreResult | undefined): 'gap' | 'zero' {
  return r?.kind === 'series' && r.countLike === true ? 'zero' : 'gap';
}

/**
 * The panel options a right-axis series beside left ones is drawn with (#565, T27-010): a plain
 * line, of the panel's width, stack, transform and missing data; no fill, no points, solid, linear.
 */
export function plainOptions(o: VisOptions | undefined): VisOptions {
  const out: VisOptions = { fillOpacity: 0, showPoints: 'never' };
  if (o === undefined) return out;
  if (o.lineWidth !== undefined && o.lineWidth > 0) out.lineWidth = o.lineWidth;
  if (o.stack !== undefined) out.stack = o.stack;
  if (o.stackGroup !== undefined) out.stackGroup = o.stackGroup;
  if (o.transform !== undefined) out.transform = o.transform;
  if (o.nulls !== undefined) out.nulls = o.nulls;
  if (o.connectBelowMs !== undefined) out.connectBelowMs = o.connectBelowMs;
  if (o.gapAboveMs !== undefined) out.gapAboveMs = o.gapAboveMs;
  return out;
}

/** `plainOptions` of a resolved style: what the renderers draw such a series with. */
export function plainOf(s: LineStyle): LineStyle {
  return {
    fill: null,
    stack: s.stack,
    points: 'never',
    ...(s.width === undefined || s.width === 0 ? {} : { width: s.width }),
    ...(s.negateY === true ? { negateY: true } : {}),
    ...(s.nulls === undefined ? {} : { nulls: s.nulls }),
    ...(s.gapAboveMs === undefined ? {} : { gapAboveMs: s.gapAboveMs }),
  };
}

/**
 * One series' own style (`SeriesStyle.own`, #565): the option keys its overrides set (`set`) over
 * the options it is drawn with otherwise (`base`: the panel's, or `plainOptions` of them), resolved
 * as a panel's are. A fill of opacity 0 is no fill.
 */
export function resolveOwn(
  base: VisOptions | undefined,
  set: LineStyleOptions,
  defaultNulls: NullsStyle | null = null,
): LineStyle {
  const s = resolveStyle(overStyle<VisOptions>(base, set), defaultNulls);
  const none = s.fill !== null && s.fill !== 'auto' && s.fill.opacity === 0;
  return none ? { ...s, fill: null } : s;
}

/**
 * `s` where no fill may be drawn (forced colours, reduced transparency; ADR-0036 decision 5): no
 * fill, bars solid, and a series that was its fill alone (width 0) a line.
 */
export function withoutFill(s: LineStyle): LineStyle {
  if (s.fill === null) return s;
  const lost = s.fill !== 'auto' && s.fill.opacity > 0 && s.width === 0 && s.draw !== 'bars';
  return { ...s, fill: null, ...(lost ? { width: size['chart-line'] } : {}) };
}

/** The style a line spec draws with: its `style`, else the ADR-0036 picture. */
export function styleOf(spec: VisSpec): LineStyle {
  return spec.kind === 'line' ? (spec.style ?? AUTO_STYLE) : AUTO_STYLE;
}

/** The side a series is drawn on: right when a right axis is specified and its style says so. */
export function seriesSide(spec: VisSpec, key: string): 'left' | 'right' {
  if (spec.kind !== 'line' || spec.axes?.some((a) => a.side === 'right') !== true) return 'left';
  return spec.seriesStyle?.[key]?.axis === 'right' ? 'right' : 'left';
}

/** Whether any series of `spec` has a style of its own (#565). */
export function hasOwnStyles(spec: VisSpec): boolean {
  if (spec.kind !== 'line' || spec.seriesStyle === undefined) return false;
  return Object.values(spec.seriesStyle).some((s) => s.own !== undefined);
}

/**
 * The style series `key` is drawn with (#565, T27-010): its own; else the panel's on the left or on
 * the only axis in use, and a plain line on the right of a `split` spec (series on both axes).
 */
export function styleFor(spec: VisSpec, key: string, split: boolean): LineStyle {
  const own = spec.kind === 'line' ? spec.seriesStyle?.[key]?.own : undefined;
  if (own !== undefined) return own;
  const panel = styleOf(spec);
  return split && seriesSide(spec, key) === 'right' ? plainOf(panel) : panel;
}

/** Where a series stands among the others of its chart. */
export interface Standing {
  readonly side: 'left' | 'right';
  /** What it is piled up with there; null: it stands alone. */
  readonly stack: StackStyle | null;
  /** It is drawn upside down (T27-005). */
  readonly isMirrored: boolean;
}

const IN_BARS: Standing = {
  side: 'left',
  stack: { mode: 'normal', group: DEFAULT_STACK_GROUP },
  isMirrored: false,
};

/** Where each of a line's or bars' series `keys` stands, by the styles and sides that the renderers draw them with. */
export function standingsOf(spec: VisSpec, keys: readonly string[]): ReadonlyMap<string, Standing> {
  const sides = new Set(keys.map((k) => seriesSide(spec, k)));
  return new Map(
    keys.map((key) => {
      if (spec.kind === 'bars') return [key, IN_BARS];
      const { stack, negateY } = styleFor(spec, key, sides.size > 1);
      return [key, { side: seriesSide(spec, key), stack, isMirrored: negateY === true }];
    }),
  );
}

/** The members of `s` with every default written out: equal texts draw the same. */
function styleText(s: LineStyle): string {
  const nulls = nullsOf(s);
  const bar = s.bar ?? DEFAULT_BAR;
  return JSON.stringify([
    s.fill !== null && s.fill !== 'auto' ? [s.fill.opacity, s.fill.gradient] : s.fill,
    s.stack === null ? null : [s.stack.mode, s.stack.group],
    s.draw ?? 'line',
    s.width ?? size['chart-line'],
    s.dash ?? null,
    s.points ?? 'never',
    s.pointSize ?? DEFAULT_POINT_SIZE,
    s.negateY === true,
    [bar.width, bar.align],
    interpolationOf(s),
    [nulls.mode, nulls.mode === 'connect' ? nulls.belowMs : null],
    gapAboveOf(s),
  ]);
}

/** Series drawn together: one axis, one style; `series` are their indices, ascending. */
export interface StyleGroup {
  readonly side: 'left' | 'right';
  readonly style: LineStyle;
  readonly series: readonly number[];
}

/**
 * The series `keys` (in legend order) by axis and style (#565, T27-010; the engine's
 * `style_groups`): left before right, then the group the side draws without an own style, then by
 * first series. An own style equal to its side's joins that group; one style on one axis is one
 * group.
 */
export function styleGroups(spec: VisSpec, keys: readonly string[]): readonly StyleGroup[] {
  const panel = styleOf(spec);
  if (spec.kind !== 'line' || spec.seriesStyle === undefined) {
    return [{ side: 'left', style: panel, series: keys.map((_, i) => i) }];
  }
  const sides = keys.map((k) => seriesSide(spec, k));
  const split = sides.includes('left') && sides.includes('right');
  const groups = new Map<string, { side: 'left' | 'right'; style: LineStyle; series: number[] }>();
  const base = {
    left: styleText(panel),
    right: styleText(split ? plainOf(panel) : panel),
  };
  keys.forEach((k, i) => {
    const side = sides[i] ?? 'left';
    const style = styleFor(spec, k, split);
    const id = `${side}${styleText(style)}`;
    const g = groups.get(id);
    if (g === undefined) groups.set(id, { side, style, series: [i] });
    else g.series.push(i);
  });
  const rank = (id: string, g: StyleGroup): number =>
    (g.side === 'right' ? 2 : 0) + (id === `${g.side}${base[g.side]}` ? 0 : 1);
  return [...groups.entries()]
    .sort(
      ([ia, a], [ib, b]) => rank(ia, a) - rank(ib, b) || (a.series[0] ?? 0) - (b.series[0] ?? 0),
    )
    .map(([, g]) => g);
}

/**
 * The series of `spec` as drawn, each in its own style (`styleFor`) and each axis's stacks apart:
 * `stackedOf` with one style for all when no series has another.
 */
export function drawnOf(series: readonly SeriesFrame[], spec: VisSpec): StackedFrame {
  if (spec.kind !== 'line' || spec.seriesStyle === undefined)
    return stackedOf(series, styleOf(spec));
  const right = (key: string): boolean => seriesSide(spec, key) === 'right';
  const n = series.filter((s) => right(s.key)).length;
  const split = n > 0 && n < series.length;
  if (!split && !hasOwnStyles(spec)) return stackedOf(series, styleOf(spec), right);
  return stackedOf(series, (key) => styleFor(spec, key, split), right);
}

/**
 * The series as drawn: a stacked series on its group's union times, its values the tops (NaN where
 * it has no finite sample: its own band shows the gap) and `bases` its band's bottoms; any other
 * series unchanged with a null base (its fill runs to the plot's floor). `raw` is each drawn
 * series' own value at each of its drawn times (NaN where it has none): tooltips show it.
 */
export interface StackedFrame {
  readonly series: readonly SeriesFrame[];
  readonly bases: readonly (Float64Array | null)[];
  readonly raw: readonly Float64Array[];
  /** A percent stack is drawn: the value axis shows 0–100 %. */
  readonly percent: boolean;
}

/** The sorted union of the members' times; the first member's array when every member shares it. */
function unionTimes(members: readonly SeriesFrame[]): Float64Array {
  const first = members[0]?.timestamps ?? new Float64Array(0);
  const same = members.every(
    (s) =>
      s.timestamps === first ||
      (s.timestamps.length === first.length && s.timestamps.every((t, i) => t === first[i])),
  );
  if (same) return first;
  const all = new Set<number>();
  for (const s of members) for (const t of s.timestamps) all.add(t);
  return Float64Array.from(all).sort();
}

/** `s`'s values on `times` (a superset of its own, both sorted): NaN where it has no sample. */
function onTimes(s: SeriesFrame, times: Float64Array): Float64Array {
  if (s.timestamps === times) return s.values;
  const out = new Float64Array(times.length).fill(NaN);
  let j = 0;
  for (let k = 0; k < times.length && j < s.timestamps.length; k++) {
    if (times[k] === s.timestamps[j]) {
      out[k] = s.values[j] ?? NaN;
      j += 1;
    }
  }
  return out;
}

/**
 * The stacks of `series` (T27-004): each group (axis, `mode` and `group`; `right` tells the series
 * of the right axis, as the engine's `axis_groups`) in legend order (the order of `series`), on its
 * union times, in f64. A value that is not finite adds 0 and leaves its own top NaN; `percent`
 * divides by the group's sum of |v| at that time (×100; sum 0 → 0), each pile held within ±100; a
 * value ≥ 0 piles up from 0, one < 0 down from 0 in its own pile. A 0 of a negated series (T27-005) belongs
 * to the pile below: its line runs on along that pile, not up to zero. Under `band` the values stay as they are, and the
 * base of each but the group's first is that one's value.
 */
export function stackSeries(
  series: readonly SeriesFrame[],
  styles: (key: string) => LineStyle,
  right?: (key: string) => boolean,
): StackedFrame {
  const groups = new Map<string, number[]>();
  series.forEach((s, i) => {
    const st = styles(s.key).stack;
    if (st === null) return;
    const g = `${st.mode}\u0000${right?.(s.key) === true ? 'right' : 'left'}\u0000${st.group}`;
    const list = groups.get(g);
    if (list === undefined) groups.set(g, [i]);
    else list.push(i);
  });
  const out: SeriesFrame[] = [...series];
  const bases: (Float64Array | null)[] = series.map(() => null);
  const raw: Float64Array[] = series.map((s) => s.values);
  let percent = false;
  for (const [g, idx] of groups) {
    const members = idx.map((i) => series[i]).filter((s) => s !== undefined);
    const times = unionTimes(members);
    const n = times.length;
    const values = members.map((s) => onTimes(s, times));
    const below = members.map((s) => styles(s.key).negateY === true);
    const pct = g.startsWith('percent\u0000');
    percent ||= pct;
    if (g.startsWith('band\u0000')) {
      idx.forEach((i, m) => {
        const [s, v] = [series[i], values[m] ?? new Float64Array(n)];
        if (s === undefined) return;
        out[i] = { ...s, timestamps: times, values: v };
        raw[i] = v;
        if (m === 0) return;
        const first = values[0] ?? v;
        bases[i] = v.map((own, k) => {
          const to = first[k] ?? NaN;
          return Number.isFinite(own) && Number.isFinite(to) ? to : own;
        });
      });
      continue;
    }
    const sum = new Float64Array(n);
    if (pct) {
      for (const v of values) {
        for (let k = 0; k < n; k++) {
          const x = v[k] ?? NaN;
          if (Number.isFinite(x)) sum[k] = (sum[k] ?? 0) + Math.abs(x);
        }
      }
    }
    const pos = new Float64Array(n);
    const neg = new Float64Array(n);
    idx.forEach((i, m) => {
      const v = values[m] ?? new Float64Array(n);
      const top = new Float64Array(n).fill(NaN);
      const base = new Float64Array(n).fill(NaN);
      for (let k = 0; k < n; k++) {
        const x0 = v[k] ?? NaN;
        if (!Number.isFinite(x0)) continue;
        const total = sum[k] ?? 0;
        const x = pct ? (total === 0 ? 0 : (x0 / total) * 100) : x0;
        // A percent pile never passes ±100 (the shares' rounding would widen the axis to 120 %).
        if (x > 0 || (x === 0 && below[m] !== true)) {
          base[k] = pos[k] ?? 0;
          pos[k] = (pos[k] ?? 0) + x;
          if (pct && (pos[k] ?? 0) > 100) pos[k] = 100;
          top[k] = pos[k] ?? 0;
        } else {
          base[k] = neg[k] ?? 0;
          neg[k] = (neg[k] ?? 0) + x;
          if (pct && (neg[k] ?? 0) < -100) neg[k] = -100;
          top[k] = neg[k] ?? 0;
        }
      }
      const s = series[i];
      if (s === undefined) return;
      out[i] = { ...s, timestamps: times, values: top };
      bases[i] = base;
      raw[i] = v;
    });
  }
  return { series: out, bases, raw, percent };
}

/**
 * The unit of a spec's value axis on `side`: 0–100 % under a percent stack (T27-004), else the
 * axis's own (`AxisSpec.unit`, its fields', ADR-0071, #421), else the spec's (tooltips keep the
 * series' units: they show raw values).
 */
export function axisUnitOf(spec: VisSpec, side: 'left' | 'right' = 'left'): Unit {
  if (spec.kind !== 'line') return spec.unit;
  // With an own style in play the host writes each axis's unit, percent included (#565, T27-006).
  if (!hasOwnStyles(spec) && spec.style?.stack?.mode === 'percent') return { kind: 'percent' };
  return spec.axes?.find((a) => a.side === side)?.unit ?? spec.unit;
}

/** Whether `style` stacks or fills with a value (anything but the ADR-0036 picture). */
export function isStyled(style: LineStyle): boolean {
  return style.stack !== null || style.fill !== 'auto';
}

/**
 * Whether the series as drawn differ from the data (a stack, the negative-Y transform or the
 * missing-data handling, T27-002): the tooltips then show the raw values.
 */
export function transformsValues(style: LineStyle): boolean {
  return style.stack !== null || style.negateY === true || transformsMissing(style);
}

/**
 * `out` with `connect` and the break-above (T27-002) of its style applied to each drawn series, its
 * base and its raw values kept parallel; `out` itself when no style has either.
 */
function withMissing(out: StackedFrame, styles: readonly LineStyle[]): StackedFrame {
  if (!styles.some((s) => nullsOf(s).mode === 'connect' || gapAboveOf(s) !== null)) return out;
  const series: SeriesFrame[] = [];
  const bases: (Float64Array | null)[] = [];
  const raw: Float64Array[] = [];
  out.series.forEach((s, k) => {
    const base = out.bases[k] ?? null;
    const r = out.raw[k] ?? s.values;
    const style = styles[k] ?? AUTO_STYLE;
    const m = missingData(s.timestamps, s.values, base, r, nullsOf(style), gapAboveOf(style));
    series.push(m.ts === s.timestamps ? s : { ...s, timestamps: m.ts, values: m.top });
    bases.push(m.base);
    raw.push(m.raw);
  });
  return { ...out, series, bases, raw };
}

const stacked = new WeakMap<readonly SeriesFrame[], Map<string, StackedFrame>>();

/** What of `s` changes the values drawn: the cache key of its stacked frame. */
const valuesKey = (s: LineStyle): string =>
  `${s.stack === null ? '' : `${s.stack.mode}\u0000${s.stack.group}`}\u0000${s.negateY === true ? 'neg' : ''}\u0000${missingKey(s)}`;

/**
 * `stackSeries` of `series` under `style`, one for all or one per key (#565), each axis on its own
 * (`right`, T27-004), cached per series list, styles and sides; the series as they are (null bases)
 * when no style stacks or transforms the values. The order (T27-002, T27-004, T27-005), per series:
 * `zero` draws a NaN as 0, the values are negated, stacked, and then `connect` and the break-above
 * apply to the series as drawn; the raw values stay the data's (a zeroed NaN stays NaN: the tooltip
 * reads "no value").
 */
export function stackedOf(
  series: readonly SeriesFrame[],
  style: LineStyle | ((key: string) => LineStyle),
  right?: (key: string) => boolean,
): StackedFrame {
  const styles = series.map((s) => (typeof style === 'function' ? style(s.key) : style));
  if (!styles.some(transformsValues)) {
    return {
      series,
      bases: series.map(() => null),
      raw: series.map((s) => s.values),
      percent: false,
    };
  }
  let byStyle = stacked.get(series);
  if (byStyle === undefined) {
    byStyle = new Map();
    stacked.set(series, byStyle);
  }
  // Only a stack depends on the sides.
  const sides =
    right === undefined || !styles.some((s) => s.stack !== null)
      ? ''
      : series.map((s) => (right(s.key) ? 1 : 0)).join('');
  const k = `${sides}\u0001${typeof style === 'function' ? styles.map(valuesKey).join('\u0001') : valuesKey(style)}`;
  let f = byStyle.get(k);
  if (f === undefined) {
    const negate = styles.map((s) => s.negateY === true);
    const zero = styles.map((s) => nullsOf(s).mode === 'zero');
    const zeroed = zero.includes(true)
      ? series.map((s, i) => (zero[i] === true ? { ...s, values: zeroNulls(s.values) } : s))
      : series;
    // T27-005: the values are negated before they stack.
    const flipped = negate.includes(true) ? negatedSeries(zeroed) : zeroed;
    const src = negate.includes(false)
      ? zeroed.map((s, i) => (negate[i] === true ? (flipped[i] ?? s) : s))
      : flipped;
    const byKey = new Map(series.map((s, i) => [s.key, styles[i] ?? AUTO_STYLE]));
    const out = stackSeries(src, (key) => byKey.get(key) ?? AUTO_STYLE, right);
    // The raw values are the data's own on the drawn times: never zeroed, never negated.
    const raw = out.raw.map((r, i) => {
      const [data, drawn] = [series[i], out.series[i]];
      if ((zero[i] !== true && negate[i] !== true) || data === undefined || drawn === undefined) {
        return r;
      }
      return onTimes(data, drawn.timestamps);
    });
    f = withMissing({ ...out, raw }, styles);
    byStyle.set(k, f);
  }
  return f;
}

/** Whether any of `series` is drawn negated (T27-005). */
export function negatesAny(spec: VisSpec, series: readonly SeriesFrame[]): boolean {
  if (!hasOwnStyles(spec)) return styleOf(spec).negateY === true;
  return series.some((s) => styleFor(spec, s.key, false).negateY === true);
}

/** How a series' swatch draws its style: a stroke's pattern, points alone, or bars; the edge of a range, and its middle. */
export type SwatchShape = 'line' | 'edge' | 'middle' | 'dash' | 'dot' | 'disc' | 'square';

/**
 * The swatch shape of each of `spec`'s series `keys` (#565, T28 §4.3); null when no series has a
 * style of its own, where a swatch is a plain square.
 */
export function swatchShapes(
  spec: VisSpec,
  keys: readonly string[],
): ((key: string) => SwatchShape) | null {
  if (!hasOwnStyles(spec)) return null;
  const sides = new Set(keys.map((k) => seriesSide(spec, k)));
  const isBand = (key: string): boolean =>
    styleFor(spec, key, sides.size > 1).stack?.mode === 'band';
  const hasBand = keys.some(isBand);
  return (key) => {
    const s = styleFor(spec, key, sides.size > 1);
    // A range: its edges are fine, and the line in the middle is what is looked for.
    if (hasBand && s.dash == null) return isBand(key) ? 'edge' : 'middle';
    if (s.draw === 'bars') return 'square';
    if (s.draw === 'points') return 'disc';
    // Its fill alone.
    if (s.width === 0 && s.fill !== null) return 'square';
    return s.dash === undefined || s.dash === null ? 'line' : s.dash === 'dot' ? 'dot' : 'dash';
  };
}

/**
 * The JSON of a line frame spec's `{style, axes}` (absent: null), and its `own` styles by series
 * key when it has any (#565); null for any other kind. The
 * editor's preview and the board panel carry it as `data-panel-style` (plan #411 §4.4), so a test
 * can see the preview draw what the saved spec draws.
 */
export function styleSignature(spec: VisSpec): string | null {
  if (spec.kind !== 'line') return null;
  const own = Object.entries(spec.seriesStyle ?? {}).flatMap(([k, s]) =>
    s.own === undefined ? [] : [[k, s.own] as const],
  );
  return JSON.stringify({
    style: spec.style ?? null,
    axes: spec.axes ?? null,
    ...(own.length === 0 ? {} : { own: Object.fromEntries(own) }),
  });
}
