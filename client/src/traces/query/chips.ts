import type { Place, Refusal } from './edit';
import type { Condition, Reading, Span } from './read';

export type ChipAction = 'remove' | 'negate' | 'replace';

export interface Chip extends Span {
  /** Null: all of the text, or what follows its conditions. */
  readonly at: Place | null;
  /** In words, such as “duration over 2s”. */
  readonly words: string;
  /** Null: written by hand. */
  readonly condition: Condition | null;
  readonly can: readonly ChipAction[];
}

interface Chips {
  readonly steps: readonly (readonly Chip[])[];
  readonly hand: Chip | null;
}
export const chipsOf = (_r: Reading): Chips => ({ steps: [[]], hand: null });
export const whyWords = (why: Refusal): string => why;
