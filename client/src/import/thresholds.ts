/**
 * A source's thresholds as a panel's (#888 M3; VIZ-057, T28 §4.3). The source colours by "value ≥ step", with a
 * colour below the first step; here a value crosses steps `above` (v ≥ step) or `below` (v ≤ step) and has the
 * worst state it crosses. The rule above all: **no value that the source shows as healthy gets a trouble
 * state.** So a state that ends at an edge gets the largest number below the edge.
 */
import { MAX_THRESHOLD_ABS, MIN_THRESHOLD_ABS } from '../boards/spec';
import type { ThresholdState, ValueRange } from '../engine/api';
import { inValues, percentAt, SEVERITY, type Thresholds } from '../vis/thresholds';
import { list, number, own, rec, text, type Rec } from './json';
import type { NoteCode } from './report';
import { percentSpan } from './units';

export type ShownState = 'ok' | ThresholdState;

/** A source's colour as a state; `sure` false for a colour that means no state of its own (blue, grey, …). */
export interface ColourState {
  readonly state: ShownState;
  readonly sure: boolean;
}

const NEUTRAL: ColourState = { state: 'ok', sure: false };
const OK: ColourState = { state: 'ok', sure: true };
const WATCH: ColourState = { state: 'watch', sure: true };
const DEGRADED: ColourState = { state: 'degraded', sure: true };
const FAILING: ColourState = { state: 'failing', sure: true };
const NAMED: Readonly<Record<string, ColourState>> = {
  green: OK,
  yellow: WATCH,
  orange: DEGRADED,
  red: FAILING,
};

/** Hue in degrees, and whether the colour has one at all. */
function hueOf(r: number, g: number, b: number): number | null {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (max === 0 || d / 255 < 0.12) return null;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

/** The red, green and blue of a hex or `rgb()` text; null for another one, or one that can't be seen. */
export function channels(c: string): [number, number, number] | null {
  const hex = /^#([0-9a-f]{3,8})$/.exec(c)?.[1];
  if (hex !== undefined) {
    const wide = hex.length <= 4 ? Array.from(hex, (x) => x + x).join('') : hex;
    if (wide.length !== 6 && wide.length !== 8) return null;
    if (wide.length === 8 && wide.endsWith('00')) return null;
    const n = (i: number): number => Number.parseInt(wide.slice(i, i + 2), 16);
    return [n(0), n(2), n(4)];
  }
  const m =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]{1,8})\s*)?\)$/.exec(c);
  if (m === null || Number(m[4] ?? '1') === 0) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** The state of a colour: green ok, yellow watch, orange degraded, red failing, in every shade. */
export function colourState(colour: string): ColourState {
  const c = colour.trim().toLowerCase();
  const name = c.replace(/^(super-light|semi-dark|light|dark)-/, '');
  if (Object.hasOwn(NAMED, name)) return NAMED[name] ?? NEUTRAL;
  const rgb = channels(c);
  const hue = rgb === null ? null : hueOf(...rgb);
  if (hue === null) return NEUTRAL;
  if (hue < 15 || hue >= 340) return FAILING;
  if (hue < 40) return DEGRADED;
  if (hue < 70) return WATCH;
  if (hue < 170) return OK;
  return NEUTRAL;
}

const f64 = new Float64Array(1);
const u64 = new BigInt64Array(f64.buffer);

/** The largest double below `v`; for 0 the smallest a threshold may be. */
export function justBelow(v: number): number {
  if (v === 0) return -MIN_THRESHOLD_ABS;
  f64[0] = v;
  u64[0] = (u64[0] ?? 0n) + (v > 0 ? -1n : 1n);
  return f64[0];
}
/** The smallest double above `v`; for 0 the smallest a threshold may be. */
export const justAbove = (v: number): number => (v === 0 ? MIN_THRESHOLD_ABS : -justBelow(-v));

const inRange = (v: number): boolean =>
  v === 0 || (Math.abs(v) >= MIN_THRESHOLD_ABS && Math.abs(v) <= MAX_THRESHOLD_ABS);

/** The colours of a source, from low to high: `state` from `from` on (−∞ first). */
export interface Band {
  readonly from: number;
  readonly state: ShownState;
}

export interface ThresholdResult {
  readonly thresholds?: Thresholds;
  readonly codes: readonly NoteCode[];
}

const sev = (s: ShownState): number => (s === 'ok' ? 0 : SEVERITY[s]);

/** Bands in order, of equal edges the last, without neighbours of one state. */
export function bandsOf(bands: readonly Band[]): Band[] {
  const sorted = bands.map((b, i) => ({ b, i })).sort((x, y) => x.b.from - y.b.from || x.i - y.i);
  const out: Band[] = [];
  for (const { b } of sorted) {
    if (out[out.length - 1]?.from === b.from) out.pop();
    if (out[out.length - 1]?.state !== b.state) out.push(b);
  }
  return out;
}

const label = (sign: string, v: number): string => `${sign} ${String(v)}`;

/** The steps of `above` for every band with a state, or of `below` for the bands up to the next edge. */
function stepsOf(b: readonly Band[], direction: 'above' | 'below'): Thresholds {
  const steps = b.flatMap((x, i) => {
    if (x.state === 'ok') return [];
    if (direction === 'above') {
      return Number.isFinite(x.from) ? [{ value: x.from, state: x.state, label: '' }] : [];
    }
    const to = b[i + 1]?.from;
    return to === undefined
      ? []
      : [{ value: justBelow(to), state: x.state, label: label('<', to) }];
  });
  return { direction, steps };
}

/** Whether `t` gives a state to some value that the bands show as healthy. */
function marksHealthy(b: readonly Band[], t: Thresholds): boolean {
  const first = b.find((x) => Number.isFinite(x.from))?.from ?? 0;
  const points = b.flatMap((x, i) => {
    const from = Number.isFinite(x.from) ? x.from : first - 1;
    const to = b[i + 1]?.from ?? from + 2;
    return [
      { v: from, state: x.state },
      { v: from + (to - from) / 2, state: x.state },
    ];
  });
  return points.some(
    (p) =>
      p.state === 'ok' &&
      t.steps.some((s) => (t.direction === 'above' ? p.v >= s.value : p.v <= s.value)),
  );
}

/** The thresholds of bands, on a kind that draws them as bands (`banded`) or only colours a value by them. */
export function thresholdsOf(raw: readonly Band[], banded: boolean): ThresholdResult {
  const b = bandsOf(raw);
  if (b.length === 0 || b.every((x) => x.state === 'ok')) return { codes: [] };
  if (b.length === 1) return { codes: ['thresholdsConstant'] };
  if (b.some((x) => Number.isFinite(x.from) && !inRange(x.from)))
    return { codes: ['thresholdsRange'] };
  const states = b.map((x) => sev(x.state));
  const rising = states[0] === 0 && states.every((s, i) => i === 0 || s >= (states[i - 1] ?? 0));
  if (rising) return { thresholds: stepsOf(b, 'above'), codes: [] };
  const falling =
    states[states.length - 1] === 0 && states.every((s, i) => i === 0 || s <= (states[i - 1] ?? 0));
  if (falling) {
    const thresholds = stepsOf(b, 'below');
    if (thresholds.steps.some((s) => !inRange(s.value))) return { codes: ['thresholdsRange'] };
    return {
      thresholds,
      codes: [
        ...(b.some((x) => x.from === 0) ? (['thresholdZero'] as const) : []),
        ...(banded ? (['thresholdBand'] as const) : []),
      ],
    };
  }
  for (const direction of ['above', 'below'] as const) {
    const t = stepsOf(b, direction);
    if (
      t.steps.length > 0 &&
      t.steps.length <= 8 &&
      t.steps.every((s) => inRange(s.value)) &&
      !marksHealthy(b, t)
    ) {
      return { thresholds: t, codes: ['thresholdsMixed'] };
    }
  }
  return { codes: ['thresholdsDropped'] };
}

/** A colour of the source from `from` on, up to the next one. */
export interface ColourStep {
  readonly from: number;
  readonly colour: string;
}

/** Whether the colour of `s` says that a value is in trouble. */
export const isTrouble = (colour: string): boolean => colourState(colour).state !== 'ok';

/** Steps in order, of equal edges the last, without neighbours of one colour. */
function inOrder(steps: readonly ColourStep[]): ColourStep[] {
  const out: ColourStep[] = [];
  for (const s of [...steps].sort((a, b) => (a.from === b.from ? 0 : a.from - b.from))) {
    if (out.at(-1)?.from === s.from) out.pop();
    if (out.at(-1)?.colour.toLowerCase() !== s.colour.toLowerCase()) out.push(s);
  }
  return out;
}

/** How a step's number is a value, and what is said of it; null for percent of a span that isn't known. */
function scaleOf(defaults: Rec): {
  readonly scale: (v: number) => number;
  readonly codes: readonly NoteCode[];
  /** What the percents are of. */
  readonly of?: ValueRange;
} | null {
  if (text(defaults, 'thresholds', 'mode') !== 'percentage') return { scale: (v) => v, codes: [] };
  const span = percentSpan(text(defaults, 'unit'));
  const min = number(defaults, 'min') ?? (span === null ? null : 0);
  const max = number(defaults, 'max') ?? span;
  if (min === null || max === null || min >= max) return null;
  const both = number(defaults, 'min') !== null && number(defaults, 'max') !== null;
  return {
    scale: (v) => percentAt(v, min, max),
    codes: [both ? 'thresholdsPercent' : 'thresholdsAssumed'],
    of: { min, max },
  };
}

/** The colours of a field configuration's `defaults` by its thresholds; none without a scale. */
export function colourSteps(defaults: Rec): readonly ColourStep[] {
  const by = scaleOf(defaults);
  if (by === null) return [];
  return inOrder(
    list(defaults, 'thresholds', 'steps').map((s, i) => {
      const v = number(s, 'value');
      return { from: i === 0 || v === null ? -Infinity : by.scale(v), colour: text(s, 'color') };
    }),
  );
}

/** Without colours of its own: green, orange, red. */
const DEFAULTS = Object.keys(NAMED).filter((c) => NAMED[c] !== WATCH);

/** The same of the oldest form (`listThresholds`). */
export function listSteps(edges: string, colours: readonly unknown[]): readonly ColourStep[] {
  const values = edges
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '')
    .map(Number);
  if (values.some((v) => !Number.isFinite(v))) return [];
  return inOrder(
    [-Infinity, ...values].map((from, i) => {
      const c = colours[i];
      return { from, colour: typeof c === 'string' ? c : (DEFAULTS[i] ?? '') };
    }),
  );
}

/** `got`, whose percents were turned into values of `of`, with those percents where ours are the same; else null. */
function asPercents(
  got: ThresholdResult,
  percents: readonly Band[],
  of: ValueRange,
  banded: boolean,
): Thresholds | null {
  // One that ends at an edge is just under it, which a percent can't be sure to be.
  if (got.thresholds?.direction !== 'above') return null;
  const { thresholds } = thresholdsOf(percents, banded);
  if (thresholds === undefined || thresholds.steps.some((s) => s.value < 0 || s.value > 100))
    return null;
  const within = [of.min, of.max].every((v) => Math.abs(v) <= MAX_THRESHOLD_ABS);
  return within && JSON.stringify(inValues(thresholds, of)) === JSON.stringify(got.thresholds)
    ? { direction: 'above', mode: 'percent', steps: thresholds.steps }
    : null;
}

/**
 * The thresholds of a field configuration's `defaults`. Percent steps need a span: min and max, or a percent
 * unit's own; they stay percents where `percent` (T28-003), else they are values of it.
 */
export function fieldThresholds(defaults: Rec, banded: boolean, percent = false): ThresholdResult {
  const th = rec(defaults, 'thresholds');
  const steps = list(th, 'steps');
  // The source has thresholds of its own then, red from 80; whether they apply depends on its release.
  if (steps.length === 0) return { codes: ['thresholdDefault'] };
  const codes: NoteCode[] = [];
  const by = scaleOf(defaults);
  if (by === null && steps.length > 1) return { codes: ['thresholdsDropped'] };
  const scale = by?.scale ?? ((v: number): number => v);
  codes.push(...(by?.codes ?? []));
  const shown = steps.map((s) => colourState(text(s, 'color')));
  // One that a step at the same value covers is nowhere in the source.
  const sure =
    by === null
      ? shown.every((c) => c.sure)
      : colourSteps(defaults).every((x) => colourState(x.colour).sure);
  const bandsBy = (to: (v: number) => number): Band[] =>
    steps.map((s, i) => {
      const v = number(s, 'value');
      return { from: i === 0 || v === null ? -Infinity : to(v), state: shown[i]?.state ?? 'ok' };
    });
  const bands = bandsBy(scale);
  let got = thresholdsOf(bands, banded);
  const kept =
    percent && by?.of !== undefined
      ? asPercents(
          got,
          bandsBy((v) => v),
          by.of,
          banded,
        )
      : null;
  if (kept !== null) {
    got = { ...got, thresholds: kept };
    if (codes[0] === 'thresholdsPercent') codes.shift();
  }
  const trouble = bands.some((b) => b.state !== 'ok');
  if (!trouble) return { codes: sure ? [] : ['fixedColour'] };
  if (!sure) codes.push('thresholdColours');
  return { ...got, codes: [...(got.thresholds === undefined ? [] : codes), ...got.codes] };
}

/** The colour of `defaults`' only step, when it stands for no state; null for a state, or more steps. */
export function oneColour(defaults: Rec): string | null {
  const [step, ...more] = list(rec(defaults, 'thresholds'), 'steps');
  const colour = text(step, 'color');
  return step === undefined || more.length > 0 || colourState(colour).sure ? null : colour;
}

/** The oldest form: `a,b` and three colours. */
export function listThresholds(edges: string, colours: readonly unknown[]): ThresholdResult {
  const values = edges
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x !== '')
    .map(Number);
  if (values.length === 0) return { codes: [] };
  if (values.some((v) => !Number.isFinite(v))) return { codes: ['thresholdsDropped'] };
  // Without colours of its own: green, orange, red.
  const states = [0, ...values].map((_, i) => {
    const c = colours[i];
    return typeof c === 'string' ? colourState(c) : ([OK, DEGRADED, FAILING][i] ?? NEUTRAL);
  });
  const bands = [-Infinity, ...values].map((from, i): Band => ({
    from,
    state: states[i]?.state ?? 'ok',
  }));
  const got = thresholdsOf(bands, false);
  const unsure = listSteps(edges, colours).some((x) => !colourState(x.colour).sure);
  if (bands.every((b) => b.state === 'ok')) return { codes: unsure ? ['fixedColour'] : [] };
  return { ...got, codes: [...(unsure ? (['thresholdColours'] as const) : []), ...got.codes] };
}

const MODES: Readonly<Record<string, ColourState>> = {
  critical: FAILING,
  warning: DEGRADED,
  ok: OK,
};

/** An old graph's areas: `gt` and `lt`, both without their own edge. */
export function graphThresholds(xs: readonly unknown[]): ThresholdResult {
  const codes: NoteCode[] = [];
  const steps = {
    above: [] as Thresholds['steps'][number][],
    below: [] as Thresholds['steps'][number][],
  };
  for (const x of xs) {
    const v = number(x, 'value');
    if (v === null) continue;
    const mode = text(x, 'colorMode');
    const c = MODES[mode] ?? colourState(text(x, 'lineColor') || text(x, 'fillColor'));
    if (!c.sure) codes.push('thresholdColours');
    if (c.state === 'ok') continue;
    const op = own(x, 'op') === 'lt' ? 'lt' : 'gt';
    const value = op === 'gt' ? justAbove(v) : justBelow(v);
    if (!inRange(v) || !inRange(value)) {
      codes.push('thresholdsRange');
      continue;
    }
    const into = op === 'gt' ? steps.above : steps.below;
    const same = into.findIndex((s) => s.value === value);
    if (same >= 0) into.splice(same, 1);
    into.push({ value, state: c.state, label: label(op === 'gt' ? '>' : '<', v) });
  }
  if (steps.above.length === 0 && steps.below.length === 0) return { codes };
  if (steps.above.length > 0 && steps.below.length > 0) codes.push('thresholdsMixed');
  codes.push('thresholdBand');
  const direction = steps.above.length > 0 ? 'above' : 'below';
  return { thresholds: { direction, steps: steps[direction].slice(0, 8) }, codes };
}
