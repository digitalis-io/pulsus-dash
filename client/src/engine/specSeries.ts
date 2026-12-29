/**
 * What a time chart's spec says of its single series, by their keys, apart from the rest (ADR-0095). It belongs to the
 * data: a spec that differs in no more than this is sent with the data that it is of. Pure.
 */
import type { VisSpec } from './api';

/** `spec` without all that it has by series key. */
function sharedPart(spec: VisSpec): object {
  if (spec.kind === 'bars') return { ...spec, colours: undefined, categoryOrder: undefined };
  if (spec.kind !== 'line') return spec;
  return { ...spec, seriesStyle: undefined, fieldFormat: undefined, laneNames: undefined };
}

/** `spec` without the colours of its series. */
function colourless(spec: VisSpec): object {
  if (spec.kind === 'bars') return { ...spec, colours: undefined };
  if (spec.kind !== 'line' || spec.seriesStyle === undefined) return spec;
  const styles = Object.entries(spec.seriesStyle).flatMap(([key, { axis, own }]) =>
    axis === undefined && own === undefined ? [] : [[key, { axis, own }] as const],
  );
  const seriesStyle = styles.length === 0 ? undefined : Object.fromEntries(styles);
  return { ...spec, seriesStyle };
}

const alike = (a: object, b: object): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Whether two specs differ in nothing but what they say of single series. */
export const sameButSeries = (a: VisSpec, b: VisSpec): boolean =>
  a.kind === b.kind && alike(sharedPart(a), sharedPart(b));

/** Whether two specs differ in nothing but the colours of series, which move no mark. */
export const sameButColours = (a: VisSpec, b: VisSpec): boolean =>
  a.kind === b.kind && alike(colourless(a), colourless(b));
