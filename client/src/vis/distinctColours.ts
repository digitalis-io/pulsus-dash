/**
 * The settled colours of a chart's series, put where the chart reads them (T02-005, T22-004, ADR-0095): on the spec of a
 * line and of bars over time, on the marks of the other kinds. Only what differs from the usual colour is written, so a
 * chart in which nothing clashes is what it was. Never in the data of a time chart, which would be uploaded again.
 */
import type { VisSpec } from '../engine/api';
import { seriesColourIndex, settleColours, type Coloured } from '../engine/canvas2d/seriesColour';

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
  const xs = held.map(({ key, labels }): Coloured => {
    const colourIndex = chosen?.[key];
    const beyond = !inside.has(key);
    return { key, labels, beyond, ...(colourIndex === undefined ? {} : { colourIndex }) };
  });
  const settled = settleColours(xs);
  const moved = xs.flatMap((x) => {
    const i = settled.get(x.key);
    return i === undefined || i === seriesColourIndex(x) ? [] : [[x.key, i] as const];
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

/** The colours on `spec`, by series key; undefined for none: each has its usual one. */
export function coloursOn(spec: VisSpec): Readonly<Record<string, number>> | undefined {
  if (spec.kind === 'bars') return spec.colours;
  if (spec.kind !== 'line' || spec.seriesStyle === undefined) return undefined;
  const all = Object.entries(spec.seriesStyle).flatMap(([key, { colour }]) =>
    colour === undefined ? [] : [[key, colour] as const],
  );
  return all.length === 0 ? undefined : Object.fromEntries(all);
}
