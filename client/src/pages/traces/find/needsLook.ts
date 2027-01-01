/** Which rows of the list need a look. Not built yet. */
import type { Groups, TraceValue } from '../../../api/traces';

interface ListRow {
  readonly value: TraceValue | null;
  readonly times: number | null;
  readonly why: 'failed' | 'slow' | null;
}
export const listOf = (
  _rows: Groups['rows'],
  _before: Groups['rows'] | null,
): { readonly look: readonly ListRow[]; readonly rest: readonly ListRow[] } => ({
  look: [],
  rest: [],
});
