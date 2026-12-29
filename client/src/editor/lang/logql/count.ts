/** The query that counts the lines of a log query, for a panel or an alert made from it (T09 §4.10). */
import type { Refusal } from './edit';
import { numberKind } from './literals';
import { readQuery, selects } from './read';

export interface CountOptions {
  /** What each point counts: a duration such as `5m`, or a variable for one such as `$__interval`. */
  readonly range: string;
  /** One series for each value of this field; it must be one that the query's own stages give, or a label. */
  readonly by?: string | undefined;
}

export type CountResult =
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: Refusal };

const RANGE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** The server's own (`logs/fields.go`): no line has it, so that all count as one series. */
const NO_FIELD = 'pulsus_dash_field';

/**
 * Counts the lines that `text` shows. Lines that a parser can't read stay in the list with an error on them, but one of
 * them is enough for the database to refuse a count. So the errors are dropped, after the query's own stages, which may
 * look at them. Only one label is kept: else every line with fields of its own is a series.
 */
export function countQuery(text: string, { range, by }: CountOptions): CountResult {
  const refused = (reason: Refusal): CountResult => ({ ok: false, reason });
  const q = readQuery(text);
  if (q.kind === 'metric') return refused('metric');
  if (q.kind === 'hand') return refused('by-hand');
  if (
    q.stages.some((s) => s.kind === 'hand') ||
    (q.selector !== null && (!q.selector.closed || q.selector.items.some((m) => m.kind === 'hand')))
  ) {
    return refused('unfinished');
  }
  // It takes a number out of each line, so its lines are counted already.
  if (q.stages.some((s) => s.kind === 'other' && s.name === 'unwrap')) return refused('metric');
  if (!selects(q.selector)) return refused('needs-label');
  if (numberKind(range) !== 'duration' && !RANGE.test(range)) return refused('number');
  if (by !== undefined && !NAME.test(by)) return refused('name');
  const kept =
    q.stages.length === 0 && by === undefined
      ? ''
      : ` | drop __error__, __error_details__ | keep ${by ?? NO_FIELD}`;
  const group = by === undefined ? '' : ` by (${by}) `;
  return { ok: true, text: `sum${group}(count_over_time(${text.trim()}${kept} [${range}]))` };
}
