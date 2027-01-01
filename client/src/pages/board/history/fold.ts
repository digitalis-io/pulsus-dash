/** The rows of a board's history (SRF-023). */
import type { BoardHistoryEvent, BoardVersionInfo } from '../../../api/boardHistory';

export type Row =
  | { readonly kind: 'version'; readonly version: BoardVersionInfo }
  | { readonly kind: 'saves'; readonly saves: readonly BoardVersionInfo[] }
  | { readonly kind: 'event'; readonly event: BoardHistoryEvent };
export type Span = readonly [from: number, to: number];

export const rowsOf = (
  _: readonly BoardVersionInfo[],
  _events: readonly BoardHistoryEvent[],
  _live: number,
  _dayOf: (ms: number) => string,
): readonly Row[] => [];
export const writtenInPersonal = (
  _: readonly BoardVersionInfo[],
  _events: readonly BoardHistoryEvent[],
  _live: number,
  _more: boolean,
): { readonly mine: readonly Span[]; readonly hidden: readonly Span[] } => ({
  mine: [],
  hidden: [],
});
