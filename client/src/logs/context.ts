/**
 * Context lines around Filter lines hits (T26-023; #373). Stub: implemented in the next commit.
 */
import type { ShownSequence } from './dedupe';
import type { OrdRange } from './logBuffer';

/** Context lines: 0 is None. */
export type ContextLines = 0 | 2 | 5 | 10;
/** The Context lines choices in menu order (T26-025). */
export const CONTEXT_CHOICES = [0, 2, 5, 10] as const;

export function contextSequence(
  _hits: ArrayLike<number>,
  _n: number,
  _held: OrdRange,
  _ctx: 2 | 5 | 10,
): ShownSequence {
  return {
    length: 0,
    ordAt: () => -1,
    hitAt: () => true,
    gapBefore: () => 0,
    countAt: () => 1,
    source: {},
  };
}
