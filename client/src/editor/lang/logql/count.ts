/** The query that counts the lines of a log query, for a panel or an alert made from it (T09 §4.10). */
import { editCount, type CountEdit } from './countEdit';
import type { Refusal } from './edit';
import { readQuery } from './read';

export interface CountOptions {
  /** What each point counts: a duration such as `5m`, or a variable for one such as `$__interval`. */
  readonly range: string;
  /** One series for each value of this field; it must be one that the query's own stages give, or a label. */
  readonly by?: string | undefined;
}

export type CountResult =
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: Refusal };

/**
 * Counts the lines that `text` shows, those that a parser can't read included: what `editCount` writes for it.
 */
export function countQuery(text: string, { range, by }: CountOptions): CountResult {
  const refused = (reason: Refusal): CountResult => ({ ok: false, reason });
  const q = readQuery(text);
  // With `unwrap` it takes a number out of each line, so its lines are counted already.
  if (q.kind === 'metric' || q.stages.some((s) => s.kind === 'other' && s.name === 'unwrap')) {
    return refused('metric');
  }
  const lines: CountEdit = { do: 'measure', measure: { of: 'lines' } };
  const field = { name: by ?? '', source: 'query', parsers: [] } as const;
  const r = editCount(text.trim(), by === undefined ? lines : [lines, { do: 'group', field }], {
    range,
  });
  if (r.ok) return r;
  switch (r.reason) {
    // No edit that is made here gives these.
    case 'several':
    case 'no-count':
    case 'ungrouped':
    case 'own-number':
    case 'top':
      return refused('by-hand');
    default:
      return refused(r.reason);
  }
}
