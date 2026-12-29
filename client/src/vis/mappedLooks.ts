/**
 * What comes of a value mapping (T28-005): the state or the colour of a mark, and its text with the number beside it.
 * Apart from `mappings.ts`, which every page loads.
 */
import type { PanelVis } from '../api/types';
import type { Mark, StatTile } from '../data/frames';
import type { FieldFormat, FieldMapping } from '../engine/api';
import type { State } from '../theme/stateColours';
import { formatField, formatMark, mappedText } from './fieldFormat';
import { hasThresholds } from './thresholds';

/** What a mapping gives a mark: a state, or a series colour and then no state. */
export interface Look {
  readonly state: State | null;
  readonly colourIndex?: number;
}

/**
 * What `m` makes of a value that has the state `byThresholds`; null: nothing, all stays. A state is taken instead of
 * that one, since its author judged this very value. A series colour hides no state that isn't OK, nor one that
 * nobody knows (T22-023).
 */
export function lookOf(m: FieldMapping | null, byThresholds: State | null): Look | null {
  const c = m?.colour;
  if (c === undefined) return null;
  if (c.role === 'state') return { state: c.state ?? 'unknown' };
  if (byThresholds !== null && byThresholds !== 'ok') return null;
  return { state: null, colourIndex: c.index ?? 0 };
}

/**
 * Whether thresholds are set for a stat's tile and can't judge it, and no value mapping colours it: it has no colour, or
 * it would look healthy (T22-032).
 */
export const isUnjudged = (x: Mark & Pick<StatTile, 'unjudged' | 'mappedColour'>): boolean =>
  x.unjudged === true && x.state === null && x.mappedColour === undefined;

/** Whether a mapping of any of the panel's fields gives a value a state. */
export const mapsStates = ({ fields }: Pick<PanelVis, 'fields'>): boolean =>
  [fields?.defaults, ...(fields?.overrides ?? []).map((o) => o.set)].some(
    (s) => s?.mappings?.some((m) => m.colour?.role === 'state') === true,
  );

/**
 * Whether values of the panel can have a state: by its thresholds, a field's own, or a mapping of any of its fields.
 * Percents count without limits too: those of one field may be known, and no series colour shows beside them (T22-032).
 */
export const hasStates = (vis: Pick<PanelVis, 'thresholds' | 'fields'>): boolean =>
  hasThresholds(vis) ||
  vis.fields?.overrides?.some((o) => o.set.thresholds !== undefined) === true ||
  mapsStates(vis);

/** `f` without its mappings: for a number that is none of the field's values (a target, a total, a scale). */
export const plainFormat = ({ unit, decimals, noValue }: FieldFormat): FieldFormat => ({
  unit,
  decimals,
  noValue,
});

/** What stands after the text that a mapping gives `v`, `· 0`; null without one. */
export const numberBeside = (v: number, f: FieldFormat): string | null =>
  mappedText(v, f) === null ? null : `· ${formatField(v, plainFormat(f))}`;

/** A mark's value, with the number beside the text of a mapping: `DOWN · 0`. */
export function formatBoth(v: number, f: FieldFormat, missing: string): string {
  const text = formatMark(v, f, missing);
  const number = numberBeside(v, f);
  return number === null ? text : `${text} ${number}`;
}
