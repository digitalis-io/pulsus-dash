/**
 * The settled colours of a chart's series, put where the chart reads them (T02-005, T22-004, ADR-0095): on the spec of a
 * line and of bars over time, on the marks of the other kinds. Only what differs from the usual colour is written, so a
 * chart in which nothing clashes is what it was. Never in the data of a time chart, which would be uploaded again.
 */
import type { FrameData } from '../data/frames';
import type { VisSpec } from '../engine/api';
import { CALM_SERIES, seriesColourIndex } from '../engine/canvas2d/seriesColour';
import { calmIndex, tilesOf } from '../engine/canvas2d/statGround';
import { framePlan, type FramePlan } from './framePlan';
import { settleColours, type Coloured } from './settleColours';

/** `marks` (tiles, bars, slices, groups) in their order, each in its settled colour; one that keeps its own as it is. */
export function withDistinct<M extends Coloured>(marks: readonly M[]): M[] {
  const settled = settleColours(marks);
  return marks.map((m) => {
    const colourIndex = settled.get(m.key);
    return colourIndex === undefined || colourIndex === seriesColourIndex(m)
      ? m
      : { ...m, colourIndex };
  });
}

/**
 * The colour of each of a stat's `tiles`, by key: told apart within the calm ones (T22-023). `title`: `StatSpec.colourOf`,
 * else its title. A level is no colour of its own here, since the calm ones have none for trouble.
 */
export function tileColours(
  tiles: readonly Coloured[],
  title: string,
): ReadonlyMap<string, number> {
  return settleColours(
    tiles,
    CALM_SERIES,
    (x) => calmIndex(title, x, tiles.length < 2),
    (x) => x.colourIndex ?? null,
  );
}

/** `tiles` of the stat `all`, each in its settled colour; `tiles` itself where every one has its usual one. */
export function withDistinctTiles<T extends Coloured>(
  tiles: readonly T[],
  all: readonly Coloured[],
  title: string,
): readonly T[] {
  const settled = tileColours(all, title);
  const single = all.length < 2;
  const own = (x: T): number => x.colourIndex ?? calmIndex(title, x, single);
  if (tiles.every((x) => (settled.get(x.key) ?? own(x)) === own(x))) return tiles;
  return tiles.map((x) => {
    const colourIndex = settled.get(x.key) ?? own(x);
    return colourIndex === own(x) ? x : { ...x, colourIndex };
  });
}

/**
 * `spec` with the settled colours of the series `shown`, and of those that only `held` has: beyond the time shown.
 * `spec` itself where none moves. What is on it already was chosen.
 */
export function withSeriesColours(
  spec: VisSpec,
  shown: readonly Coloured[],
  held: readonly Coloured[] = shown,
): VisSpec {
  if (spec.kind !== 'line' && spec.kind !== 'bars') return spec;
  const chosen = coloursOn(spec);
  const inside = new Set(shown.map((s) => s.key));
  const xs = held.map(({ key, labels, colourIndex: own }): Coloured => {
    const colourIndex = chosen?.[key] ?? own;
    const beyond = !inside.has(key);
    return { key, labels, beyond, ...(colourIndex === undefined ? {} : { colourIndex }) };
  });
  return withColours(spec, xs, settleColours(xs));
}

/** `spec` with the `settled` colours of `xs`; `spec` itself where none moves. */
export function withColours(
  spec: VisSpec,
  xs: readonly Coloured[],
  settled: ReadonlyMap<string, number>,
): VisSpec {
  if (spec.kind !== 'line' && spec.kind !== 'bars') return spec;
  const chosen = coloursOn(spec);
  const moved = xs.flatMap((x) => {
    const i = settled.get(x.key);
    // A renderer knows the usual one by the key and the labels alone.
    const isThere =
      i === chosen?.[x.key] || i === seriesColourIndex({ key: x.key, labels: x.labels });
    return i === undefined || isThere ? [] : [[x.key, i] as const];
  });
  if (moved.length === 0) return spec;
  // By key, so that another order in the answer is no other spec.
  const sorted = <V>(all: readonly (readonly [string, V])[]): Record<string, V> =>
    Object.fromEntries([...all].sort(([a], [b]) => (a < b ? -1 : 1)));
  if (spec.kind === 'bars') return { ...spec, colours: sorted(moved) };
  const styles = spec.seriesStyle ?? {};
  const seriesStyle = sorted([
    ...Object.entries(styles).filter(([key]) => !moved.some(([k]) => k === key)),
    ...moved.map(([key, colour]) => [key, { ...styles[key], colour }] as const),
  ]);
  return { ...spec, seriesStyle };
}

/**
 * `framePlan` of what has no colours of its own (Explore, a rule's preview, an alert's chart), its series told apart among
 * all of `r`, so that one on its own keeps its colour. A panel settles them after its fields.
 */
export function distinctPlan(...[vis, r, o]: Parameters<typeof framePlan>): FramePlan {
  const plan = framePlan(vis, r, o);
  if (plan.data === null || r.kind !== 'series') return plan;
  return { ...plan, spec: withSeriesColours(plan.spec, r.series) };
}

/** The colours on `spec`, by series key; undefined for none: each has its usual one. */
export function coloursOn(spec: VisSpec): Readonly<Record<string, number>> | undefined {
  if (spec.kind === 'bars') return spec.colours;
  if (spec.kind !== 'line' || spec.seriesStyle === undefined) return undefined;
  const all = Object.entries(spec.seriesStyle).flatMap(([key, { colour }]) =>
    colour === undefined ? [] : [[key, colour] as const],
  );
  return all.length === 0 ? undefined : Object.fromEntries(all);
}

/** The tiles of a stat, each in the colour that it is drawn in. */
export function tilesInColour(spec: VisSpec, data: FrameData): readonly Coloured[] {
  const colours = drawnColours(spec, data);
  return tilesOf(data).map(({ key, labels }) => {
    const colourIndex = colours?.[key];
    return { key, labels, ...(colourIndex === undefined ? {} : { colourIndex }) };
  });
}

/** The colours that a chart of `spec` over `data` draws its series or tiles in, by key, for the Inspector's accent. */
export function drawnColours(
  spec: VisSpec,
  data: FrameData | null,
): Readonly<Record<string, number>> | undefined {
  if (data === null || (spec.kind !== 'stat' && data.kind !== 'stats')) return coloursOn(spec);
  const tiles = tilesOf(data);
  return Object.fromEntries(
    tiles.map((x) => [
      x.key,
      x.mappedColour ??
        (spec.kind === 'stat' && x.colourIndex === undefined
          ? calmIndex(spec.colourOf ?? spec.title, x, tiles.length < 2)
          : seriesColourIndex(x)),
    ]),
  );
}
