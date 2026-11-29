/**
 * Line styles (T27 §4.2, §5; #405, T27 I-1): the panel's style options resolved to one `LineStyle`,
 * and the stacks (T27-004) built from it. The engine's `dash-scene::style` is the same algorithm
 * on the same fixtures (`engine/fixtures/style-stack.json`, T27-010): both stack in f64, in legend
 * order per group, on the union of the group's sample times.
 *
 * I-1 resolves the fill (T27-003) and the stack (T27-004); the other `LineStyle` members of T27 §5
 * (draw style, interpolation, width, dash, points, nulls, negative-Y, bars, axis) land with #406–#408.
 */
import type { VisOptions } from '../api/types';
import type { SeriesFrame } from '../data/frames';
import type { FillStyle, LineStyle, StackStyle, Unit, VisSpec } from '../engine/api';

/** The stack group of a series without `stackGroup` (T27 §6). */
export const DEFAULT_STACK_GROUP = 'A';

/** The style of a panel with no style option: the ADR-0036 picture, no stack. */
export const AUTO_STYLE: LineStyle = Object.freeze({ fill: 'auto', stack: null });

/** Stub (#406): the board style. */
export const BOARD_STYLE: LineStyle = AUTO_STYLE;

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

/** The panel-level style of a line panel's (valid) options. */
export function resolveStyle(o: VisOptions | undefined): LineStyle {
  const fill = fillOf(o);
  const stack = stackOf(o);
  return fill === 'auto' && stack === null ? AUTO_STYLE : { fill, stack };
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
 * The stacks of `series` (T27-004): each group (`mode` and `group`) in legend order (the order of
 * `series`), on its union times, in f64. A value that is not finite adds 0 and leaves its own top
 * NaN; `percent` divides by the group's sum of |v| at that time (×100; sum 0 → 0), each pile held
 * within ±100; a value ≥ 0 piles up from 0, one < 0 down from 0 in its own pile.
 */
export function stackSeries(
  series: readonly SeriesFrame[],
  styles: (key: string) => LineStyle,
): StackedFrame {
  const groups = new Map<string, number[]>();
  series.forEach((s, i) => {
    const st = styles(s.key).stack;
    if (st === null) return;
    const g = `${st.mode}\u0000${st.group}`;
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
 * The unit of a spec's value axis: 0–100 % under a percent stack (T27-004), else the spec's own
 * (tooltips keep the spec's unit: they show raw values).
 */
export function axisUnitOf(spec: VisSpec): Unit {
  return spec.kind === 'line' && spec.style?.stack?.mode === 'percent'
    ? { kind: 'percent' }
    : spec.unit;
}

/** Whether `style` stacks or fills with a value (anything but the ADR-0036 picture). */
export function isStyled(style: LineStyle): boolean {
  return style.stack !== null || style.fill !== 'auto';
}

const stacked = new WeakMap<readonly SeriesFrame[], Map<string, StackedFrame>>();

/**
 * `stackSeries` of `series` under one panel-level `style`, cached per series list and style; the
 * series as they are (null bases) when the style does not stack.
 */
export function stackedOf(series: readonly SeriesFrame[], style: LineStyle): StackedFrame {
  if (style.stack === null) {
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
  const k = `${style.stack.mode}\u0000${style.stack.group}`;
  let f = byStyle.get(k);
  if (f === undefined) {
    f = stackSeries(series, () => style);
    byStyle.set(k, f);
  }
  return f;
}
