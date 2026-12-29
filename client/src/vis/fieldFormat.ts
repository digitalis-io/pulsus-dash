/**
 * A field value's text (#421; T28-003, ADR-0071): the one formatting rule of every surface that
 * prints a field's value. Kept apart from the resolver (`fields.ts`), so the surfaces and the
 * Canvas 2D engine import only number formatting.
 */
import type { FieldFormat, FieldFormats } from '../engine/api';
import { formatTick, formatValue, type Unit } from '../i18n/format';
import { mappingOf } from './mappings';

/** The text that a value mapping gives `v` (T28-005); null for none. */
export const mappedText = (v: number | null, f: Pick<FieldFormat, 'mappings'>): string | null =>
  mappingOf(v, f.mappings)?.text ?? null;

/**
 * A field value's text (T28-003): a missing value (null or NaN) is the field's `noValue`, else
 * `missing` (the surface's own text); a mapped one its mapping's text (T28-005); with decimals, that many fraction digits after the unit's
 * scaling (`formatTick`); without, the unit's three significant digits (`formatValue`).
 */
export function formatField(v: number | null, f: FieldFormat, missing = '—'): string {
  if (v === null || Number.isNaN(v)) return f.noValue ?? missing;
  return (
    mappedText(v, f) ??
    (f.decimals === null ? formatValue(v, f.unit) : formatTick(v, f.unit, f.decimals))
  );
}

/** A mark's value: one that is not finite is the field's `noValue`, else `missing` (#565). */
export const formatMark = (v: number, f: FieldFormat, missing: string): string =>
  formatField(Number.isFinite(v) ? v : null, f, missing);

/** Key `key`'s format of `formats`, else `unit` at three significant digits. */
export function formatOf(
  formats: FieldFormats | null | undefined,
  key: string,
  unit: Unit,
): FieldFormat {
  return formats?.[key] ?? { unit, decimals: null, noValue: null };
}
