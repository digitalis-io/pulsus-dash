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
import type { VisOptions } from '../api/types';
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
import { DEFAULT_BAR, DEFAULT_DASH, negatedSeries } from './drawStyle';
import {
  gapAboveOf,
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
 * One `LineStyle` per series key (T27 §5): the panel's style, then each key's override (T28, #158;
 * none until then) member by member.
 */
export function resolveStyles(
  _kind: 'line',
  options: VisOptions | undefined,
  overrides: ReadonlyMap<string, Partial<LineStyle>>,
  keys: readonly string[],
): ReadonlyMap<string, LineStyle> {
  const base = resolveStyle(options);
  return new Map(keys.map((k) => [k, { ...base, ...overrides.get(k) }]));
}

/** The style a line spec draws with: its `style`, else the ADR-0036 picture. */
export function styleOf(spec: VisSpec): LineStyle {
  return spec.kind === 'line' ? (spec.style ?? AUTO_STYLE) : AUTO_STYLE;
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
 * union times, in f64. A value that is not finite adds 0 and leaves its own top
 * NaN; `percent` divides by the group's sum of |v| at that time (×100; sum 0 → 0), each pile held
 * within ±100; a value ≥ 0 piles up from 0, one < 0 down from 0 in its own pile.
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
    const pct = g.startsWith('percent\u0000');
    percent ||= pct;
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
        if (x >= 0) {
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
  if (spec.style?.stack?.mode === 'percent') return { kind: 'percent' };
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
 * `out` with `connect` and the break-above (T27-002) applied to each drawn series, its base and
 * its raw values kept parallel; `out` itself when `style` has neither.
 */
function withMissing(out: StackedFrame, style: LineStyle): StackedFrame {
  const nulls = nullsOf(style);
  const gap = gapAboveOf(style);
  if (nulls.mode !== 'connect' && gap === null) return out;
  const series: SeriesFrame[] = [];
  const bases: (Float64Array | null)[] = [];
  const raw: Float64Array[] = [];
  out.series.forEach((s, k) => {
    const base = out.bases[k] ?? null;
    const r = out.raw[k] ?? s.values;
    const m = missingData(s.timestamps, s.values, base, r, nulls, gap);
    series.push(m.ts === s.timestamps ? s : { ...s, timestamps: m.ts, values: m.top });
    bases.push(m.base);
    raw.push(m.raw);
  });
  return { ...out, series, bases, raw };
}

const stacked = new WeakMap<readonly SeriesFrame[], Map<string, StackedFrame>>();

/**
 * `stackSeries` of `series` under one panel-level `style`, each axis on its own (`right`, T27-004),
 * cached per series list, style and sides; the
 * series as they are (null bases) when the style neither stacks nor transforms the values. The
 * order (T27-002, T27-004, T27-005): `zero` draws a NaN as 0, the values are negated, stacked,
 * and then `connect` and the break-above apply to the series as drawn; the raw values stay the
 * data's (a zeroed NaN stays NaN: the tooltip reads "no value").
 */
export function stackedOf(
  series: readonly SeriesFrame[],
  style: LineStyle,
  right?: (key: string) => boolean,
): StackedFrame {
  const negate = style.negateY === true;
  if (!transformsValues(style)) {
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
  const st = style.stack;
  // Only a stack depends on the sides.
  const sides =
    st === null || right === undefined ? '' : series.map((s) => (right(s.key) ? 1 : 0)).join('');
  const k = `${sides}\u0000${st === null ? '' : `${st.mode}\u0000${st.group}`}\u0000${negate ? 'neg' : ''}\u0000${missingKey(style)}`;
  let f = byStyle.get(k);
  if (f === undefined) {
    const zero = nullsOf(style).mode === 'zero';
    const zeroed = zero ? series.map((s) => ({ ...s, values: zeroNulls(s.values) })) : series;
    // T27-005: the values are negated before they stack.
    const src = negate ? negatedSeries(zeroed) : zeroed;
    const out = stackSeries(src, () => style, right);
    // The raw values are the data's own on the drawn times: never zeroed, never negated.
    const own =
      zero || negate
        ? {
            ...out,
            raw: out.series.map((d, i) => {
              const data = series[i];
              return data === undefined ? d.values : onTimes(data, d.timestamps);
            }),
          }
        : out;
    f = withMissing(own, style);
    byStyle.set(k, f);
  }
  return f;
}

/**
 * The JSON of a line frame spec's `{style, axes}` (absent: null); null for any other kind. The
 * editor's preview and the board panel carry it as `data-panel-style` (plan #411 §4.4), so a test
 * can see the preview draw what the saved spec draws.
 */
export function styleSignature(spec: VisSpec): string | null {
  if (spec.kind !== 'line') return null;
  return JSON.stringify({ style: spec.style ?? null, axes: spec.axes ?? null });
}
