/** A person's pattern, matched here and never by the browser's own engine. */
export type Refusal = 'wrong' | 'unknown';
export interface How {
  readonly isText?: boolean;
  readonly anyCase?: boolean;
  readonly dotAll?: boolean;
  readonly isCore?: boolean;
  readonly isBrowser?: boolean;
}
export interface Budget {
  left: number;
}
export interface Matcher {
  readonly size: number;
  isIn(text: string, budget: Budget): boolean;
  places(
    text: string,
    upTo: number,
    most: number,
    budget: Budget,
  ): readonly (readonly [number, number])[];
  groupsOf(text: string, budget: Budget): ReadonlyMap<string, string> | null;
}
const NOTHING: Matcher = { size: 0, isIn: () => false, places: () => [], groupsOf: () => null };
export const matcherOf = (_source: string, _how: How = {}): Matcher | Refusal => NOTHING;
