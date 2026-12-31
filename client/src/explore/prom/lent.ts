/** Labels that another metric can lend (T07-037, T09 §4.9), as the source answers them. */
import type { Pairing } from '../../api/promBrowse';

export interface Lent {
  readonly label: string;
  readonly from: Pairing;
}

/** The labels of one metric that the first hasn't. */
export const lentBy = (p: Pairing, own: ReadonlySet<string>): readonly Lent[] =>
  (p.brings ?? []).filter((l) => !own.has(l)).map((label) => ({ label, from: p }));

/** Each label once, from the metric that pairs most: the answer has that one first. */
export function lentLabels(all: readonly Pairing[], own: ReadonlySet<string>): readonly Lent[] {
  const by = new Map<string, Lent>();
  for (const p of all) for (const l of lentBy(p, own)) if (!by.has(l.label)) by.set(l.label, l);
  return [...by.values()];
}
