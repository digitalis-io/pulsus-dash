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
 * The colour index of series `s` of `spec`: the one on the spec, which a person gave it (T28-004) or which it took
 * where its usual one was taken (`settleColours`), before its level's and its key's. The one reader for all that
 * draws or names a series of a time chart.
 */
export function seriesColourOf(
  spec: VisSpec,
  s: { readonly key: string; readonly labels: Readonly<Record<string, string>> },
): number {
  const given =
    spec.kind === 'line'
      ? spec.seriesStyle?.[s.key]?.colour
      : spec.kind === 'bars'
        ? spec.colours?.[s.key]
        : undefined;
  return given ?? seriesColourIndex(s);
}

const PALETTE: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 7];

/** What a colour is settled for: a series, tile, bar or slice of one chart. */
export interface Coloured {
  readonly key: string;
  readonly labels: Readonly<Record<string, string>>;
  /** One that a person or the panel's fields chose: it never moves. */
  readonly colourIndex?: number;
  /** Outside the time shown: it changes no colour of what is. */
  readonly beyond?: boolean;
}

/** A colour that never moves: a chosen one, else a level's. */
const fixedIndex = (x: Coloured): number | null => x.colourIndex ?? levelColourIndex(x.labels);

/**
 * The colour of each of `xs`, the series of one chart, by key (T02-005, ADR-0095): no two look alike by accident while
 * the palette lasts. The `fixed` ones stay, alike or not. Every other keeps its `usual` colour where that is free, and
 * else takes the next free one after it. They are asked in the order of their keys, so that the same series have the same
 * colours whatever their values and their order. Past the palette the rest have their usual colour.
 */
export function settleColours(
  xs: readonly Coloured[],
  palette: readonly number[] = PALETTE,
  usual: (x: Coloured) => number = seriesColourIndex,
  fixed: (x: Coloured) => number | null = fixedIndex,
): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  const taken = new Set<number>();
  const give = (x: Coloured, i: number): void => {
    taken.add(i);
    out.set(x.key, i);
  };
  // What is shown first: what lies beyond it goes round that.
  for (const beyond of [false, true]) {
    const free: Coloured[] = [];
    for (const x of xs) {
      if ((x.beyond ?? false) !== beyond) continue;
      const i = fixed(x);
      if (i === null) free.push(x);
      else give(x, i);
    }
    free.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const rest = free.splice(palette.filter((i) => !taken.has(i)).length);
    const moved = free.filter((x) => {
      const i = usual(x);
      if (taken.has(i)) return true;
      give(x, i);
      return false;
    });
    for (const x of moved) {
      const at = palette.indexOf(usual(x));
      const next = palette.map((_, k) => palette[(at + k) % palette.length] ?? 0);
      give(x, next.find((i) => !taken.has(i)) ?? usual(x));
    }
    for (const x of rest) out.set(x.key, usual(x));
  }
  return out;
}

/** 0..7: the series-N token index of the series; the one it was given (chosen, or settled in its chart) first. */
export function seriesColourIndex(s: {
  readonly key: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly colourIndex?: number;
}): number {
  // key_hash mod 8: the low three bits of the last hex digit.
  return s.colourIndex ?? levelColourIndex(s.labels) ?? parseInt(s.key.at(-1) ?? '0', 16) & 7;
}
