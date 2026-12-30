/** How the stub pairs two metrics (T07-037). */
import type { PromMatcher } from '../promBrowse';

export type Labels = Readonly<Record<string, string>>;
interface Side {
  readonly all: readonly Labels[];
  readonly under: readonly PromMatcher[];
}

export const pairingOf = (
  metric: string,
  _one: Side,
  _other: Side,
  on: readonly string[] = [],
) => ({
  metric,
  on,
  dropped: [],
  shared: [],
  differ: [],
  brings: [],
  clash: [],
  left: 0,
  paired: 0,
  many: 'none' as const,
});
