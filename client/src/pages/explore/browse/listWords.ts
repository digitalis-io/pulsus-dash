/** What a card says of a list that isn't whole, so that none looks as if it were (SRF-091); null: nothing. */
import type { ListCount } from '../../../api/lists';
import type { ListView } from '../../../explore/lists/useList';
import { count, tq } from '../../../i18n/messages.promPage';

export interface ListNote {
  readonly text: string;
  readonly onRetry?: () => void;
}

export function listNote(
  v: Pick<ListView<unknown>, 'state' | 'minFind' | 'retry' | 'rows'>,
): ListNote | null {
  switch (v.state) {
    case 'some':
      return { text: tq(v.minFind === 3 ? 'list.some.3' : 'list.some') };
    case 'many':
      return { text: tq('list.many') };
    case 'slow':
      return { text: tq('list.slow'), onRetry: v.retry };
    case 'refused':
      return { text: tq('list.refused') };
    case 'busy':
      return { text: tq('list.busy') };
    case 'failed':
      return v.rows.length === 0 ? null : { text: tq('list.failed'), onRetry: v.retry };
    case 'reading':
    case 'all':
    case 'none':
      return null;
  }
}

/** A number as it is: “1,000+” where it is the least. */
export const countWords = (c: ListCount): string =>
  c.is === 'at_least' ? `${count(c.n === 1_001 ? 1_000 : c.n)}+` : count(c.n);
