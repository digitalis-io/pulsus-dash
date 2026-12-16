/**
 * The log stream's view and the patterns view's choices (T26-040, T26-048, T26-051): Lines or
 * Patterns, the sort order, and the URL or saved values read as them.
 */
import type { PatternBaseline } from '../api/types';
import type { MessageId } from '../i18n/t';

export type LogMode = 'lines' | 'patterns';
export type PatternSort = 'care' | 'count' | 'az';

export const LOG_MODES: readonly LogMode[] = ['lines', 'patterns'];
export const PATTERN_BASELINES: readonly PatternBaseline[] = ['prev', '1d', '7d'];
export const PATTERN_SORTS: readonly PatternSort[] = ['care', 'count', 'az'];

/** A baseline's name in the Baseline selects (T26-051). */
export const PATTERN_BASELINE_LABEL: Readonly<Record<PatternBaseline, MessageId>> = {
  prev: 'logs.patterns.baseline.prev',
  '1d': 'logs.patterns.baseline.1d',
  '7d': 'logs.patterns.baseline.7d',
};

/** A URL or saved value as a view: `patterns` only for `patterns`. */
export function logModeOf(v: string | null | undefined): LogMode {
  return v === 'patterns' ? 'patterns' : 'lines';
}

/** A URL or saved value as a baseline: `prev` and `1d` kept, anything else `7d`. */
export function patternBaselineOf(v: string | null | undefined): PatternBaseline {
  return v === 'prev' || v === '1d' ? v : '7d';
}
