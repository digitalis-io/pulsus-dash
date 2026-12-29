/**
 * The baseline delta (T22-012, ADR-0051): pure, with no import of the planners, so the Canvas 2D
 * stat tile and the DOM tile buttons read the same text. `deltaText` is the unqualified delta that
 * the table view and CSV show.
 */
import type { Completeness } from '../data/decode';
import type { FieldFormat, StatSpec } from '../engine/api';
import { formatValue, type Unit } from '../i18n/format';
import { t } from '../i18n/t';
import { mappedText } from './fieldFormat';

const NO_UNIT: Unit = { kind: 'none' };

/** Whether the value or its baseline shows as a mapping's text. */
const asText = (v: number, b: number, f: FieldFormat): boolean =>
  mappedText(v, f) !== null || mappedText(b, f) !== null;

/**
 * The baseline delta (T22-012): `▲`, `▼` or `=`, a space, `formatValue(|d|)` and ` %`, with
 * d = (v − b)/|b| × 100; null when b is null, 0 or not finite, or v is not finite, or where either shows as a
 * mapping's text in the format `f`: from UP to DOWN is no percentage (T28-005).
 */
export function deltaText(v: number, b: number | null, f?: FieldFormat): string | null {
  if (b === null || b === 0 || !Number.isFinite(b) || !Number.isFinite(v)) return null;
  if (f !== undefined && asText(v, b, f)) return null;
  const d = ((v - b) / Math.abs(b)) * 100;
  const glyph = d > 0 ? '▲' : d < 0 ? '▼' : '=';
  return `${glyph} ${formatValue(Math.abs(d), NO_UNIT)} %`;
}

export interface StatDelta {
  /** The delta as drawn, qualified when the baseline run is incomplete; null: none. */
  readonly text: string | null;
  /** Why there is no delta (the tile's tooltip); null when there is one, or where a text says what was before. */
  readonly reason: string | null;
  /** The tooltip's baseline note when the baseline run is incomplete (T22-006 (3)). */
  readonly note: string | null;
}

/**
 * A tile's delta of `v` against `b` (T22-012): none, with the reason, when b is missing, not finite
 * or 0, or v is not finite; else `deltaText`, with ` (baseline truncated)` or ` (baseline limited)`
 * when the baseline run `q` is truncated or warned (T22-006 (3)), and the matching tooltip note.
 */
export function statDelta(
  v: number,
  b: number | null,
  q: Completeness | null,
  f?: FieldFormat,
): StatDelta {
  if (b === null || !Number.isFinite(b)) {
    return { text: null, reason: t('stat.delta.noBaseline'), note: null };
  }
  if (f !== undefined && asText(v, b, f)) return { text: null, reason: null, note: null };
  if (b === 0) return { text: null, reason: t('stat.delta.zero'), note: null };
  const text = deltaText(v, b);
  if (text === null) return { text: null, reason: t('stat.delta.noValue'), note: null };
  if (q?.truncated === true) {
    return {
      text: t('stat.delta.truncated', { delta: text }),
      reason: null,
      note: t('coverage.baselineTruncated'),
    };
  }
  const w = q?.warnings.length ?? 0;
  if (w > 0) {
    return {
      text: t('stat.delta.limited', { delta: text }),
      reason: null,
      note: t(w === 1 ? 'coverage.baselineLimitedOne' : 'coverage.baselineLimited', { n: w }),
    };
  }
  return { text, reason: null, note: null };
}

/** A tile spec's comparison: its offset and, without an answer, whether the run is out or failed. */
export function baselineSpec(
  offset: NonNullable<StatSpec['baselineOffset']> | null,
  answered: boolean,
  comparison: StatSpec['comparison'],
): Pick<StatSpec, 'baselineOffset' | 'comparison'> {
  if (offset === null || (!answered && comparison === undefined)) return {};
  return { baselineOffset: offset, ...(comparison === undefined ? {} : { comparison }) };
}
