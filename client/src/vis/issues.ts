/** The issue counts of T22-023 (#414): a stub until the implementation. */
import type { State } from '../data/frames';
import type { ThresholdState } from '../engine/api';
import type { TableModel } from './table/model';

export interface IssueCounts {
  readonly failing: number;
  readonly degraded: number;
  readonly watch: number;
}
export interface IssuePart {
  readonly state: ThresholdState;
  readonly glyph: string;
  readonly n: number;
}
export function issueCounts(states: Iterable<State | null>): IssueCounts | null {
  void states;
  return { failing: -1, degraded: -1, watch: -1 };
}
export function issueParts(c: IssueCounts | null): IssuePart[] {
  void c;
  return [];
}
export function issueText(c: IssueCounts | null): string {
  void c;
  return '?';
}
export function worstIssue(c: IssueCounts | null): ThresholdState | null {
  void c;
  return 'watch';
}
export function tableIssues(m: TableModel): IssueCounts | null {
  void m;
  return { failing: -1, degraded: -1, watch: -1 };
}
export function firstIssue(
  m: TableModel,
  order: Uint32Array,
  state: ThresholdState,
): number | null {
  void m;
  void order;
  void state;
  return -1;
}
