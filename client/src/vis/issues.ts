/**
 * The issue counts of T22-023 (VIZ-102; #414): how many marks or rows are failing, degraded and at
 * watch, counted over every mark before any cap, worst first with zero counts left out. A kind
 * without thresholds has no counts (and no chip). Shared by every T22 kind: the table counts its
 * rows by their worst cell; the bar gauge (#415) and later kinds pass their marks' states.
 */
import type { State } from '../data/frames';
import type { ThresholdState } from '../engine/api';
import { t } from '../i18n/t';
import { rowWorst, type TableModel } from './table/model';

export interface IssueCounts {
  readonly failing: number;
  readonly degraded: number;
  readonly watch: number;
}

/** The non-OK states, worst first, and their glyphs (T02 §4, `StateEncoding`). */
export const ISSUE_STATES: readonly ThresholdState[] = ['failing', 'degraded', 'watch'];
const GLYPH: Readonly<Record<ThresholdState, '■' | '◉' | '◐'>> = {
  failing: '■',
  degraded: '◉',
  watch: '◐',
};

/** The counts of `states`; null when none has a state (no thresholds). */
export function issueCounts(states: Iterable<State | null>): IssueCounts | null {
  let any = false;
  const c = { failing: 0, degraded: 0, watch: 0 };
  for (const s of states) {
    if (s === null) continue;
    any = true;
    if (s === 'failing' || s === 'degraded' || s === 'watch') c[s] += 1;
  }
  return any ? c : null;
}

export interface IssuePart {
  readonly state: ThresholdState;
  readonly glyph: '■' | '◉' | '◐';
  readonly n: number;
}

/** The non-zero counts, worst first. */
export function issueParts(c: IssueCounts | null): IssuePart[] {
  if (c === null) return [];
  return ISSUE_STATES.filter((s) => c[s] > 0).map((s) => ({ state: s, glyph: GLYPH[s], n: c[s] }));
}

/** `■ 3 failing · ◉ 1 degraded · ◐ 2 watch`; '' when nothing is non-OK. */
export function issueText(c: IssueCounts | null): string {
  return issueParts(c)
    .map((p) => `${p.glyph} ${t('issues.part', { n: p.n, state: t(`issues.state.${p.state}`) })}`)
    .join(' · ');
}

/** `3 failing, 1 degraded`: the chip's accessible text without glyphs. */
export function issueLabel(c: IssueCounts | null): string {
  return issueParts(c)
    .map((p) => t('issues.part', { n: p.n, state: t(`issues.state.${p.state}`) }))
    .join(', ');
}

/** The worst non-OK state with a count; null for none. */
export function worstIssue(c: IssueCounts | null): ThresholdState | null {
  return issueParts(c)[0]?.state ?? null;
}

/** A table's counts over every row (T22-023: pre-cap), each row by its worst cell. */
export function tableIssues(m: TableModel): IssueCounts | null {
  if (m.states.size === 0) return null;
  const rows: (State | null)[] = [];
  for (let r = 0; r < m.n; r++) rows.push(rowWorst(m, r));
  return issueCounts(rows);
}

/** The position in `order` of the first row whose worst cell is `state`; null for none. */
export function firstIssue(
  m: TableModel,
  order: Uint32Array,
  state: ThresholdState,
): number | null {
  for (let i = 0; i < order.length; i++) if (rowWorst(m, order[i] ?? 0) === state) return i;
  return null;
}
