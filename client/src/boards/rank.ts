/** Stable top-k on the client (stub). */
import type { PlannedRank, RankStat } from '../data/decode';

export type { PlannedRank, RankStat };
export type RankBy = RankStat | 'step';
export const RANK_BY: readonly RankBy[] = ['mean', 'max', 'p95', 'last', 'step'];
export const RANKED_KINDS = ['auto', 'line', 'bars', 'heatmap', 'stateTimeline'] as const;

export type RankEntryRank =
  PlannedRank | { readonly applied: false; readonly reason: 'expression'; readonly expr: string };

export interface RankEntry {
  readonly ref: string;
  readonly rank: RankEntryRank;
}

export function mayRank(_text: string): boolean {
  return false;
}

export function rankToSend(
  _kind: string,
  _rankBy: RankBy | undefined,
  _text: string,
): RankStat | null {
  return null;
}

export function rankNote(_r: PlannedRank): string {
  return '';
}

export function rankNotes(_refs: readonly RankEntry[]): string[] {
  return [];
}
