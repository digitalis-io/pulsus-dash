/**
 * The names that a source panel's queries can give to its series (#888; T28 §4.3). Pure.
 */
import type { Rec } from './json';

export interface NamedQuery {
  readonly text: string;
  readonly legend: string;
  readonly raw: Rec;
  readonly lines: boolean;
}

export const withoutAbsent = (raw: Rec, _queries: readonly NamedQuery[] | null): Rec => raw;
