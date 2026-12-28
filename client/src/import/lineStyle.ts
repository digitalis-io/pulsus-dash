/**
 * The style of a time chart in a source's file (#888 M3, D1; T27 §6, T28 §4.3): of the whole panel, and of one
 * series of it, by one mapping. Pure.
 */
import type { FieldMatcher, LineStyleOptions } from '../api/types';
import { OPTION_VALUES } from '../boards/options';
import { compileRegex, fullMatch } from '../vis/regexVm';
import { clamp, flag, list, number, own, text, type Rec } from './json';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type Style = Mutable<LineStyleOptions>;

/** Told of a setting that has no place here: its name, what it says, and whether only a look is lost. */
export type LostStyle = (key: string, says: string, rank: 'look' | 'values') => void;

const NULLS_ZERO = 'zeroNulls';
/** The dash that the source draws when the file has none. */
const SOURCE_DASH: readonly [number, number] = [10, 10];
const half = (v: number): number => Math.round(v * 2) / 2;
const pointSize = (v: number): number => Math.round(clamp(v, 1, 40));
const barWidth = (v: number): number => clamp(v, 0.1, 1);
const align = (v: number): NonNullable<Style['barAlignment']> =>
  v < 0 ? 'before' : v > 0 ? 'after' : 'centre';

/** The `custom` members of a time chart as our options; one with the default of ours is left out. */
export function styleOf(c: Rec, lost: LostStyle): Style {
  const pick = <T extends string>(set: readonly T[], k: string): T | undefined => {
    const v = text(c, k);
    const got = set.find((x) => x === v);
    if (got === undefined && v !== '' && v !== 'auto' && v !== 'none') lost(k, v, 'look');
    return got;
  };
  const o: Style = {};
  const draw = pick(OPTION_VALUES.drawStyle, 'drawStyle');
  if (draw !== undefined && draw !== 'line') o.drawStyle = draw;
  // What the source leaves out has the source's default, not ours.
  o.lineWidth = half(clamp(number(c, 'lineWidth') ?? 1, 0, 10));
  o.fillOpacity = Math.round(clamp(number(c, 'fillOpacity') ?? 0, 0, 100));
  const gradient = pick(OPTION_VALUES.gradientMode, 'gradientMode');
  if (gradient !== undefined && gradient !== 'none') o.gradientMode = gradient;
  const style = text(c, 'lineStyle', 'fill');
  if (style === 'dash' || style === 'square') {
    o.lineStyle = 'dash';
    const [on, off] = list(c, 'lineStyle', 'dash');
    const px = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) ? Math.round(clamp(v, 1, 64)) : null;
    const [a, b] = [px(on), px(off)];
    o.dash = a !== null && b !== null ? [a, b] : [...SOURCE_DASH];
  } else if (style === 'dot') o.lineStyle = 'dot';
  const shape = pick(OPTION_VALUES.lineInterpolation, 'lineInterpolation');
  if (shape !== undefined && shape !== 'linear') o.lineInterpolation = shape;
  const span = own(c, 'spanNulls');
  if (flag(c, NULLS_ZERO)) o.nulls = 'zero';
  else if (span === true) o.nulls = 'connect';
  else if (typeof span === 'number' && span >= 1) {
    o.nulls = 'connect';
    o.connectBelowMs = Math.round(span);
  }
  const gap = own(c, 'insertNulls');
  if (typeof gap === 'number' && gap >= 1) o.gapAboveMs = Math.round(gap);
  const points = pick(OPTION_VALUES.showPoints, 'showPoints');
  if (points !== undefined && points !== 'auto') o.showPoints = points;
  const size = number(c, 'pointSize');
  if (size !== null && (points === 'always' || draw === 'points')) o.pointSize = pointSize(size);
  if (draw === 'bars') {
    const w = number(c, 'barWidthFactor');
    if (w !== null) o.barWidth = barWidth(w);
    const side = number(c, 'barAlignment');
    if (side === -1 || side === 1) o.barAlignment = align(side);
  }
  const stack = text(c, 'stacking', 'mode');
  if (stack === 'normal' || stack === 'percent') {
    o.stack = stack;
    const group = text(c, 'stacking', 'group');
    // The characters and the length that a board takes, the same for the panel and each series.
    const held = Array.from(group.replace(/[^A-Za-z0-9 _-]/g, '_'))
      .slice(0, 40)
      .join('');
    if (held !== '' && held !== 'A') o.stackGroup = held;
  } else if (stack !== '' && stack !== 'none') lost('stacking', stack, 'values');
  const transform = text(c, 'transform');
  if (transform === 'negative-Y') o.transform = 'negativeY';
  else if (transform !== '') lost('transform', transform, 'values');
  return o;
}

/** The options that each setting of one series sets by itself; `settle` works out what depends on others. */
const SETS: Readonly<Record<string, readonly (keyof Style)[]>> = {
  drawStyle: ['drawStyle'],
  lineWidth: ['lineWidth'],
  fillOpacity: ['fillOpacity'],
  gradientMode: ['fillOpacity', 'gradientMode'],
  lineStyle: ['lineStyle', 'dash'],
  lineInterpolation: ['lineInterpolation'],
  spanNulls: ['nulls', 'connectBelowMs'],
  insertNulls: ['gapAboveMs'],
  showPoints: ['showPoints'],
  pointSize: [],
  barWidthFactor: [],
  barAlignment: [],
  stacking: ['stack'],
  transform: ['transform'],
};
export const isStyle = (key: string): boolean => Object.hasOwn(SETS, key);

/** Our defaults, written out where a series goes back to them from what its panel says. */
const PLAIN: Readonly<Style> = {
  drawStyle: 'line',
  gradientMode: 'none',
  lineStyle: 'solid',
  lineInterpolation: 'linear',
  nulls: 'gap',
  showPoints: 'auto',
  stack: 'none',
  transform: 'none',
};

/** The styles that put something else on the chart: what a lost one of them loses is no mere look. */
const VALUES: readonly (keyof Style)[] = ['stack', 'transform'];
export const changesValues = (s: Style): boolean => VALUES.some((k) => s[k] !== undefined);

/** What an override sets of one series' style. */
export interface OwnStyle {
  readonly style: Style;
  /** The settings without a place, by their names in the source. */
  readonly look: readonly string[];
  readonly values: readonly string[];
}

const quiet: LostStyle = () => undefined;

/** Sizes that only points and bars have: another override may draw those. */
function sizesOf(c: Rec): Style {
  const [size, width, side] = [
    number(c, 'pointSize'),
    number(c, 'barWidthFactor'),
    number(c, 'barAlignment'),
  ];
  return {
    ...(size === null ? {} : { pointSize: pointSize(size) }),
    ...(width === null ? {} : { barWidth: barWidth(width) }),
    ...(side === null ? {} : { barAlignment: align(side) }),
  };
}

/** The sizes of the points and bars of `panel` that some of `overrides` draw and the panel doesn't. */
export function sizesFor(panel: Rec, overrides: readonly (Style | undefined)[]): Style {
  const { pointSize: size, ...bars } = sizesOf(panel);
  const points = overrides.some((x) => x?.showPoints === 'always' || x?.drawStyle === 'points');
  return {
    ...(points && size !== undefined ? { pointSize: size } : {}),
    ...(overrides.some((x) => x?.drawStyle === 'bars') ? bars : {}),
  };
}

/**
 * The settings `mine` of one series (members of `custom`) on a panel with `panel`: only what they set, with a
 * default written out, since the panel or an earlier override may say otherwise.
 */
export function ownStyle(mine: Rec, panel: Rec): OwnStyle {
  const lost = { look: new Set<string>(), values: new Set<string>() };
  const base = styleOf(panel, quiet);
  const full = styleOf({ ...panel, ...mine }, (k, _says, rank) => {
    if (Object.hasOwn(mine, k)) lost[rank].add(k);
  });
  const keys = Object.keys(mine).filter(
    (k) => isStyle(k) && !lost.look.has(k) && !lost.values.has(k),
  );
  const style: Style = sizesOf(mine);
  for (const k of keys)
    for (const x of SETS[k] ?? []) {
      const v = full[x] ?? PLAIN[x];
      if (v !== undefined) Object.assign(style, { [x]: v });
    }
  // A gap that the panel has can't be taken from one series.
  if (
    keys.includes('insertNulls') &&
    full.gapAboveMs === undefined &&
    base.gapAboveMs !== undefined
  )
    lost.look.add('insertNulls');
  // Shares and values are on one axis there; here they get one each.
  if (keys.includes('stacking') && (full.stack === 'percent') !== (base.stack === 'percent'))
    lost.values.add('stacking');
  return { style, look: [...lost.look], values: [...lost.values] };
}

/**
 * The group that a series with these settings is stacked in; null without a stack. The source stacks bars, points
 * and each shape of line apart, and takes the shares of what is below zero of their own sum: each a group here.
 */
function groupOf(c: Rec, base: Style): string | null {
  const s = styleOf(c, quiet);
  if (s.stack === undefined) return null;
  const pile = (x: Style): string => {
    const draw = x.drawStyle ?? 'line';
    const shape = draw === 'bars' ? x.barAlignment : draw === 'line' ? x.lineInterpolation : null;
    const below = s.stack === 'percent' && x.transform === 'negativeY' ? 'mirrored' : null;
    return [draw === 'line' ? null : draw, shape, below]
      .filter((v) => v !== null && v !== undefined)
      .join(' ');
  };
  const mine = pile(s);
  const apart = mine === pile(base) ? '' : ` ${mine || 'line'}`;
  return `${Array.from(s.stackGroup ?? 'A')
    .slice(0, 40 - apart.length)
    .join('')}${apart}`;
}

/** An override that `settle` works on: whose series, the settings of the source, and the style made of them. */
export interface Styled {
  readonly match: FieldMatcher;
  readonly mine: Rec;
  readonly style: Style;
}

/** Whether each series that `a` chooses is one of `b`'s, none is, or nobody can tell. */
export function within(a: FieldMatcher, b: FieldMatcher): 'all' | 'none' | 'maybe' {
  if (b.by === 'type') return b.type === 'number' ? 'all' : 'none';
  if (a.by === 'type' && a.type !== 'number') return 'none';
  if (a.by === 'query' && b.by === 'query') return a.ref === b.ref ? 'all' : 'none';
  if (a.by === 'name' && b.by === 'name') return a.name === b.name ? 'all' : 'none';
  if (a.by === 'name' && b.by === 'regex') {
    const p = compileRegex(b.pattern ?? '');
    return p !== null && fullMatch(p, a.name ?? '') ? 'all' : 'none';
  }
  if (a.by === 'regex' && b.by === 'regex') {
    if (a.pattern === b.pattern) return 'all';
    // `/tx/` finds what `/x/` finds, too.
    const text1 = /^\.\*([\w -]+)\.\*$/;
    const [x, y] = [text1.exec(a.pattern ?? '')?.[1], text1.exec(b.pattern ?? '')?.[1]];
    if (x !== undefined && y !== undefined && x.includes(y)) return 'all';
  }
  return 'maybe';
}

/** What a style can't say of one override alone, and the notes when it depends on overrides that nobody can judge. */
export interface Settled {
  /** Styles to set after all overrides, for the series of a matcher. */
  readonly after: readonly { readonly match: FieldMatcher; readonly style: Style }[];
  /** How such series are stacked, and how strong their gradient is, may differ from the source. */
  readonly unsure: { readonly stack: boolean; readonly gradient: boolean };
}

/**
 * Completes the styles of the overrides `all` (changed in place) of a panel with `panel`, for each set of overrides
 * that a series can have together: the group it is stacked in, which follows from its stack, its mirror and its
 * shape, and the fill that a gradient is of. Two overrides of which neither chooses among the other's series may
 * share some: when those would then be drawn otherwise than in the source, that is said.
 */
export function settle(all: readonly Styled[], panel: Rec): Settled {
  const base = styleOf(panel, quiet);
  const after: { of: number; match: FieldMatcher; style: Style }[] = [];
  const rel = all.map((a) => all.map((b) => within(a.match, b.match)));
  const sure = (i: number, j: number): boolean => i === j || rel[i]?.[j] === 'all';
  const indices = all.map((_, i) => i);
  /** What the source and the board make of a series with the overrides `on`. */
  const seen = (on: readonly number[]): { group: boolean; fill: boolean; want: Style } => {
    const c: Rec = Object.assign({}, panel, ...on.map((i) => all[i]?.mine)) as Rec;
    const styles = [
      ...on.map((i) => all[i]?.style),
      ...after.filter((x) => on.includes(x.of)).map((x) => x.style),
    ];
    const ours: Style = Object.assign({}, base, ...styles) as Style;
    const group = groupOf(c, base);
    const { fillOpacity } = styleOf(c, quiet);
    return {
      group: group === null || group === (ours.stackGroup ?? 'A'),
      fill: fillOpacity === ours.fillOpacity,
      want: {
        ...(group === null ? {} : { stackGroup: group }),
        ...(fillOpacity === undefined ? {} : { fillOpacity }),
      },
    };
  };
  const mine = (i: number): number[] => indices.filter((j) => sure(i, j));
  for (let pass = 0; pass < 3; pass++)
    for (const i of indices) {
      const on = mine(i);
      const x = all[i];
      for (const k of ['group', 'fill'] as const) {
        const got = seen(on);
        if (got[k] || x === undefined) continue;
        const key = k === 'group' ? 'stackGroup' : 'fillOpacity';
        const value = { [key]: got.want[key] };
        const later =
          on.some((j) => j > i && all[j]?.style[key] !== undefined) ||
          after.some((y) => on.includes(y.of));
        if (later) after.push({ of: i, match: x.match, style: value });
        else Object.assign(x.style, value);
      }
    }
  const wrong = { group: false, fill: false };
  const check = (on: readonly number[]): void => {
    const got = seen(on);
    wrong.group ||= !got.group;
    wrong.fill ||= !got.fill;
  };
  for (const i of indices) {
    check(mine(i));
    for (const j of indices)
      if (j > i && rel[i]?.[j] === 'maybe' && rel[j]?.[i] === 'maybe')
        check(indices.filter((x) => sure(i, x) || sure(j, x)));
  }
  return {
    after,
    unsure: { stack: wrong.group, gradient: wrong.fill },
  };
}
