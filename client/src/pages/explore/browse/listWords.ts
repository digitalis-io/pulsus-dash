/** What a card says of a list that isn't whole, so that none looks as if it were (SRF-091); null: nothing. */
import type { ListCount } from '../../../api/lists';
import type { ListView } from '../../../explore/lists/useList';
import { useDelayedFlag } from '../../../explore/useDelayedFlag';
import { count, tq } from '../../../i18n/messages.promPage';

export interface ListNote {
  readonly text: string;
  readonly onRetry?: () => void;
}

/** So long a list may take before it says that it is still being read. */
const STILL_READING_MS = 600;

export function useListNote(v: Parameters<typeof listNote>[0]): ListNote | null {
  // Before there is anything at all the card itself says that it is being read.
  const isBegun = v.rows.length > 0 || v.isAnswered || (v.base?.rows.length ?? 0) > 0;
  const isLate = useDelayedFlag(v.state === 'reading' && isBegun, STILL_READING_MS);
  if (!isLate) return listNote(v);
  // One that has answered, and wasn't ready.
  return { text: tq('list.reading'), ...(v.isAnswered ? { onRetry: v.retry } : {}) };
}

type Noted = Omit<ListView<unknown>, 'pages'> & { readonly base?: ListView<unknown> };

function listNote(v: Noted): ListNote | null {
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

/** How many rows a list has beside those at hand; null: nobody knows. */
export const leftOf = (v: Omit<ListView<unknown>, 'pages'>): number | null =>
  v.total?.is === 'exact'
    ? Math.max(0, v.total.n - v.rows.length)
    : !v.hasMore && (v.state === 'all' || v.state === 'none')
      ? 0
      : null;

/** A number as it is: “1,000+” where it is the least. */
export const countWords = (c: ListCount): string =>
  c.is === 'at_least' ? `${count(c.n === 1_001 ? 1_000 : c.n)}+` : count(c.n);
