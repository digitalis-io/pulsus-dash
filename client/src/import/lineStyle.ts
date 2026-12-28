/**
 * The style of a time chart in a source's file (#888 M3, D1; T27 §6, T28 §4.3): of the whole panel, and of one
 * series of it, by one mapping. Pure.
 */
import type { LineStyleOptions } from '../api/types';
import { OPTION_VALUES, STACK_GROUP } from '../boards/options';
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
    if (group !== '' && group !== 'A' && STACK_GROUP.test(group)) o.stackGroup = group;
  } else if (stack !== '' && stack !== 'none') lost('stacking', stack, 'values');
  const transform = text(c, 'transform');
  if (transform === 'negative-Y') o.transform = 'negativeY';
  else if (transform !== '') lost('transform', transform, 'values');
  return o;
}

/** The options that each setting of one series sets. */
const SETS: Readonly<Record<string, readonly (keyof Style)[]>> = {
  drawStyle: ['drawStyle', 'barWidth', 'barAlignment', 'pointSize'],
  lineWidth: ['lineWidth'],
  fillOpacity: ['fillOpacity', 'gradientMode'],
  gradientMode: ['fillOpacity', 'gradientMode'],
  lineStyle: ['lineStyle', 'dash'],
  lineInterpolation: ['lineInterpolation'],
  spanNulls: ['nulls', 'connectBelowMs'],
  insertNulls: ['gapAboveMs'],
  showPoints: ['showPoints', 'pointSize'],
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
const VALUES: readonly (keyof Style)[] = ['stack', 'stackGroup', 'transform'];
export const changesValues = (s: Style): boolean => VALUES.some((k) => s[k] !== undefined);

/**
 * What the source stacks apart from others of one group: bars, points, lines of each shape, and series below zero.
 * In one group with others those would share their 100 %, and a zero of theirs would lie on the pile above zero.
 */
function pileOf(s: Style): string {
  const draw = s.drawStyle ?? 'line';
  const shape = draw === 'bars' ? s.barAlignment : draw === 'line' ? s.lineInterpolation : null;
  const below = s.transform === 'negativeY' ? 'mirrored' : null;
  return [draw === 'line' ? null : draw, shape, below]
    .filter((x) => x !== null && x !== undefined)
    .join(' ');
}

/** What an override sets of one series' style. */
export interface OwnStyle {
  readonly style: Style;
  /** The settings without a place, by their names in the source. */
  readonly look: readonly string[];
  readonly values: readonly string[];
}

/**
 * The settings `mine` of one series (members of `custom`) on a panel with `panel`: only what they set, with a
 * default written out, since the panel or an earlier override may say otherwise.
 */
export function ownStyle(mine: Rec, panel: Rec): OwnStyle {
  const lost = { look: new Set<string>(), values: new Set<string>() };
  const base = styleOf(panel, () => undefined);
  const full = styleOf({ ...panel, ...mine }, (k, _says, rank) => {
    if (Object.hasOwn(mine, k)) lost[rank].add(k);
  });
  const style: Style = {};
  const take = (k: keyof Style): void => {
    const v = full[k] ?? PLAIN[k];
    if (v !== undefined) Object.assign(style, { [k]: v });
  };
  const keys = Object.keys(mine).filter(
    (k) => isStyle(k) && !lost.look.has(k) && !lost.values.has(k),
  );
  for (const k of keys) for (const x of SETS[k] ?? []) take(x);
  // The default gradient belongs to a fill that says so.
  if (
    style.gradientMode === 'none' &&
    !Object.hasOwn(mine, 'gradientMode') &&
    base.gradientMode === undefined
  )
    delete style.gradientMode;
  // On points and bars of an earlier override, too.
  const [size, width, side] = ['pointSize', 'barWidthFactor', 'barAlignment'].map((k) =>
    keys.includes(k) ? number(mine, k) : null,
  );
  if (typeof size === 'number') style.pointSize = pointSize(size);
  if (typeof width === 'number') style.barWidth = barWidth(width);
  if (typeof side === 'number') style.barAlignment = align(side);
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
  if (full.stack !== undefined) {
    const pile = pileOf(full);
    const apart = pile === pileOf({ ...base, stack: full.stack }) ? '' : ` ${pile || 'line'}`;
    const named = text({ ...panel, ...mine }, 'stacking', 'group') || 'A';
    const group = named.replace(/[^A-Za-z0-9 _-]/g, '_').slice(0, 40 - apart.length);
    if (keys.includes('stacking') || apart !== '') style.stackGroup = `${group}${apart}`;
  }
  return { style, look: [...lost.look], values: [...lost.values] };
}
