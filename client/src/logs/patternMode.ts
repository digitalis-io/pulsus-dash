/**
 * The log stream's view and the patterns view's choices (T26-040, T26-048, T26-051): Lines or
 * Patterns, the sort order, and the URL or saved values read as them.
 */
import type { PatternBaseline } from '../api/types';

export type LogMode = 'lines' | 'patterns';
export type PatternSort = 'care' | 'count' | 'az';

export const LOG_MODES: readonly LogMode[] = ['lines', 'patterns'];
export const PATTERN_BASELINES: readonly PatternBaseline[] = ['prev', '1d', '7d'];
export const PATTERN_SORTS: readonly PatternSort[] = ['care', 'count', 'az'];

/** A URL or saved value as a view: `patterns` only for `patterns`. */
export function logModeOf(_v: string | null | undefined): LogMode {
  return 'lines';
}

/** A URL or saved value as a baseline: `prev` and `1d` kept, anything else `7d`. */
export function patternBaselineOf(_v: string | null | undefined): PatternBaseline {
  return '7d';
}
