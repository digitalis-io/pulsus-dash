/**
 * A series' colour index (VL-002, T02-005 as amended by #58): the Table 8-1a level colour for a
 * log-level series, else `key_hash mod 8`. Pure, with no token CSS: `palette.ts` re-exports it, and
 * the e2e specs import it (#173 Part 3b).
 */

import type { VisSpec } from '../api';

/**
 * The series colours that a stat's tile may take: blue, green, magenta, teal and violet. The ochre, coral and
 * olive ones would read as a warning over a large area of a healthy tile (T22-023).
 */
export const CALM_SERIES: readonly number[] = [0, 2, 3, 4, 6];

/** Labels that carry a log level, in precedence order. */
export const LEVEL_LABELS = ['level', 'detected_level'] as const;

/** Table 8-1a: lower-case level value → series colour index (0 = series-1). */
export const LEVEL_COLOUR: Readonly<Record<string, number>> = Object.freeze({
  error: 5,
  err: 5,
  critical: 5,
  crit: 5,
  fatal: 5,
  alert: 5,
  emergency: 5,
  warn: 1,
  warning: 1,
  info: 0,
  informational: 0,
  notice: 0,
  debug: 4,
  trace: 3,
  // A volume series of lines without a level (#66 Part C; Table 8-1a 1.4-rc).
  unknown: 2,
});

/** The colour index of a log level in `labels`; null without one. */
export function levelColourIndex(labels: Readonly<Record<string, string>>): number | null {
  for (const label of LEVEL_LABELS) {
    const v = labels[label];
    if (v !== undefined) return LEVEL_COLOUR[v.toLowerCase()] ?? null;
  }
  return null;
}

/**
 * The colour index of series `s` of `spec`: the one a person gave it (`SeriesStyle.colour`, T28-004), before its
 * level's and its key's. The one reader for all that draws or names a series of a time chart.
 */
export function seriesColourOf(
  spec: VisSpec,
  s: { readonly key: string; readonly labels: Readonly<Record<string, string>> },
): number {
  const given = spec.kind === 'line' ? spec.seriesStyle?.[s.key]?.colour : undefined;
  return given ?? seriesColourIndex(s);
}

/** What a colour is settled for: a series, tile, bar or slice of one chart. */
export interface Coloured {
  readonly key: string;
  readonly labels: Readonly<Record<string, string>>;
  /** One that a person or the panel's fields chose: it never moves. */
  readonly colourIndex?: number;
  /** Outside the time shown: it changes no colour of what is. */
  readonly beyond?: boolean;
}

/** The colour of each of `xs`, by key. */
export function settleColours(
  xs: readonly Coloured[],
  _palette: readonly number[] = [],
  usual: (x: Coloured) => number = seriesColourIndex,
): ReadonlyMap<string, number> {
  return new Map(xs.map((x) => [x.key, usual(x)]));
}

/** 0..7: the series-N token index of the series; the one its panel gave it (a pie's part, a chosen one) first. */
export function seriesColourIndex(s: {
  readonly key: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly colourIndex?: number;
}): number {
  // key_hash mod 8: the low three bits of the last hex digit.
  return s.colourIndex ?? levelColourIndex(s.labels) ?? parseInt(s.key.at(-1) ?? '0', 16) & 7;
}
