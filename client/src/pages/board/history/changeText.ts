/** What changed in a board, in words (SRF-023). */
import type { BoardChange } from '../../../api/boardHistory';

export interface Sentence {
  readonly part: string;
  readonly text: string;
}
export interface When {
  readonly now: number;
  readonly timeZone: string;
}

export const sentences = (_: readonly BoardChange[], _when: When): readonly Sentence[] => [];
export const together = (_: readonly (readonly BoardChange[])[]): readonly BoardChange[] => [];
