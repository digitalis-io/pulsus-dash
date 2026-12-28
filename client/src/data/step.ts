/**
 * Mirrors of the BFF's grids for stub mode; the BFF's grid is authoritative. `promGrid` is Go's
 * `PromGrid` (#62, #303), checked against `wire/fixtures/json/promql-step.json`; `logGrid` is
 * Go's `LogGrid`, checked against `wire/fixtures/json/log-step.json`.
 */
export interface Grid {
  readonly startMs: number;
  readonly endMs: number;
  readonly stepMs: number;
}

/** The PromQL step ladder in ms (#303): 15 s (the scrape interval) … 1 d, Go's `pulsusdb.PromLadder`. */
export const PROM_LADDER_MS: readonly number[] = [
  15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 720e3, 900e3, 1800e3, 3600e3, 7200e3, 10800e3, 21600e3,
  43200e3, 86400e3,
];

/** The log routes' step ladder in ms: 1 s … 1 d, the same 11 values as Go's `pulsusdb.Ladder`. */
export const LOG_LADDER_MS: readonly number[] = [
  1e3, 5e3, 10e3, 15e3, 30e3, 60e3, 300e3, 900e3, 3600e3, 21600e3, 86400e3,
];

/**
 * PromQL points a chart asks for per CSS px of its width. At one point per px a quarter-width
 * panel over 6 h gets a 60 s step, and with it a rate window of 75 s: bursts shorter than a minute
 * average away. Two points per px keep them (6 h at 400 px: 30 s); the renderers reduce each pixel
 * column of a line to its min and max, so the extra points cost no peak. Bars can't: `chartGrid`.
 */
export const PROM_POINTS_PER_PX = 2;

/**
 * The width `promGrid` is given for a chart `widthPx` CSS px wide (`chartGrid`; not for bars). The chart's CSS width is
 * still what is sent as `width_px`; the step is sent as `step_ms`.
 */
export function sampleWidthPx(widthPx: number): number {
  return widthPx * PROM_POINTS_PER_PX;
}

/** The least step of `ladder` at or over `ms`; undefined past its last. */
export function ladderUp(ms: number, ladder: readonly number[]): number | undefined {
  return ladder.find((e) => e >= ms);
}

/** The most steps a range grid has (`promGrid` and `logGrid` are null past it). */
export const MAX_STEPS = 11000;

function align(fromMs: number, toMs: number, stepMs: number): Grid {
  return {
    startMs: Math.floor(fromMs / stepMs) * stepMs,
    endMs: Math.ceil(toMs / stepMs) * stepMs,
    stepMs,
  };
}

/**
 * The PromQL grid (#303): about one point per unit of `widthPx` (the client passes
 * `sampleWidthPx`, two per CSS px; the server's `width_px`-only path, one). The step is the ladder
 * entry nearest to
 * `(toMs − fromMs) / widthPx`, the larger of two neighbours from their midpoint up
 * (`2 × span ≥ (lo + hi) × width`), at least 15 s, and raised to the next entry while the grid
 * would have more than 11 000 steps. The step is also the base of the rate window
 * (`rateWindowMs`, `max(step + 15 s, 60 s)`). `minMs`: the panel's least step (ADR-0092). `null` when 1 d still gives more than 11 000 steps.
 */
export function promGrid(fromMs: number, toMs: number, widthPx: number, minMs = 0): Grid | null {
  const span = Math.max(toMs - fromMs, 0);
  const w = Math.max(widthPx, 1);
  const L = PROM_LADDER_MS;
  let i = 0;
  while (i + 1 < L.length && 2 * span >= ((L[i] ?? 0) + (L[i + 1] ?? 0)) * w) i++;
  for (; i < L.length; i++) {
    if ((L[i] ?? 0) < minMs) continue;
    const g = align(fromMs, toMs, L[i] ?? 86400e3);
    if ((g.endMs - g.startMs) / g.stepMs <= MAX_STEPS) return g;
  }
  return null;
}

/**
 * The PromQL grid at a ladder step the client chose (#304 §A.1), Go's `PromGridStep`, checked
 * against `wire/fixtures/json/promql-step-at.json`: aligned as `promGrid` aligns; `null` when the
 * step is not a ladder entry or the grid would have more than 11 000 steps.
 */
export function promGridAt(fromMs: number, toMs: number, stepMs: number): Grid | null {
  if (!PROM_LADDER_MS.includes(stepMs)) return null;
  const g = align(fromMs, toMs, stepMs);
  return (g.endMs - g.startMs) / g.stepMs > MAX_STEPS ? null : g;
}

/**
 * The grid at the first entry of `ladder` with `entry × w ≥ span` and at least `minMs` (else its
 * last); `null` past `MAX_STEPS`.
 */
function fitGrid(
  ladder: readonly number[],
  fromMs: number,
  toMs: number,
  widthPx: number,
  minMs = 0,
): Grid | null {
  const span = Math.max(toMs - fromMs, 0);
  const w = Math.max(widthPx, 1);
  const g = align(fromMs, toMs, ladder.find((e) => e * w >= span && e >= minMs) ?? 86400e3);
  return (g.endMs - g.startMs) / g.stepMs > MAX_STEPS ? null : g;
}

/**
 * The log routes' grid (#62, unchanged by #303): the step is the first ladder entry with
 * `entry × widthPx ≥ toMs − fromMs` and at least `minMs` (the route's `min_step_ms`, #888; Go's
 * `LogGridMin`), else 1 d; the start is floored and the end raised to it.
 * `null` when the range needs more than 11 000 steps.
 */
export function logGrid(fromMs: number, toMs: number, widthPx: number, minMs = 0): Grid | null {
  return fitGrid(LOG_LADDER_MS, fromMs, toMs, widthPx, minMs);
}

/** The least CSS px of plot a time bar's step is asked for (#849). */
const BAR_STEP_PX = 4;
/** What a bars chart's value labels (up to about 12 characters) and margins take of its width at most. */
const BAR_AXIS_PX = 100;

/**
 * The most steps a bars chart `widthPx` CSS px wide asks for (#849), at least 1: one per 4 px of its
 * plot, so each bar is one step's value. A log volume sends it as its `width_px`.
 */
export function barSteps(widthPx: number): number {
  return Math.max(1, Math.floor((widthPx - BAR_AXIS_PX) / BAR_STEP_PX));
}

/**
 * The PromQL grid of a chart `widthPx` CSS px wide: every place that turns a panel's or Explore
 * chart's width into a step goes through it. Bars over time (`bars`) have at most `barSteps`, the
 * other kinds two points per px (`sampleWidthPx`). `minMs`: the least step of the panel's settings.
 */
export function chartGrid(
  fromMs: number,
  toMs: number,
  widthPx: number,
  bars: boolean,
  minMs = 0,
): Grid | null {
  return bars
    ? fitGrid(PROM_LADDER_MS, fromMs, toMs, barSteps(widthPx), minMs)
    : promGrid(fromMs, toMs, sampleWidthPx(widthPx), minMs);
}
