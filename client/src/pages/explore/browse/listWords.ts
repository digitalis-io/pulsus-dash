/** What a card says of a list that isn't whole, so that none looks as if it were (SRF-091); null: nothing. */
import type { ListCount } from '../../../api/lists';
import type { ListView } from '../../../explore/lists/useList';
import { useDelayedFlag } from '../../../explore/useDelayedFlag';
import { count, tw } from '../../../i18n/messages.queryFrame';

/** What a card needs of a list: any `ListView` or `Looked` has it. */
export interface CardView extends Pick<
  ListView<unknown>,
  'state' | 'rows' | 'isAnswered' | 'total' | 'minFind' | 'hasMore' | 'more' | 'retry'
> {
  /** Of a search: the list without the words. */
  readonly base?: { readonly rows: readonly unknown[] };
}

export interface ListNote {
  readonly text: string;
  readonly onRetry?: () => void;
}

/** So long a list may take before it says that it is still being read. */
const STILL_READING_MS = 600;

export function useListNote(v: CardView): ListNote | null {
  // Before there is anything at all the card itself says that it is being read.
  const isBegun = v.rows.length > 0 || v.isAnswered || (v.base?.rows.length ?? 0) > 0;
  const isLate = useDelayedFlag(v.state === 'reading' && isBegun, STILL_READING_MS);
  if (!isLate) return listNote(v);
  // One that has answered, and wasn't ready.
  return { text: tw('list.reading'), ...(v.isAnswered ? { onRetry: v.retry } : {}) };
}

function listNote(v: CardView): ListNote | null {
  switch (v.state) {
    case 'some':
      return { text: tw(v.minFind === 3 ? 'list.some.3' : 'list.some') };
    case 'many':
      return { text: tw('list.many') };
    case 'slow':
      return { text: tw('list.slow'), onRetry: v.retry };
    case 'refused':
      return { text: tw('list.refused') };
    case 'busy':
      return { text: tw('list.busy') };
    case 'failed':
      return v.rows.length === 0 ? null : { text: tw('list.failed'), onRetry: v.retry };
    case 'reading':
    case 'all':
    case 'none':
      return null;
  }
}

/** How many rows a list has beside those at hand; null: nobody knows. */
export const leftOf = (v: CardView): number | null =>
  v.total?.is === 'exact'
    ? Math.max(0, v.total.n - v.rows.length)
    : !v.hasMore && (v.state === 'all' || v.state === 'none')
      ? 0
      : null;

/** A number as it is: “1,000+” where it is the least. */
export const countWords = (c: ListCount): string =>
  c.is === 'at_least' ? `${count(c.n === 1_001 ? 1_000 : c.n)}+` : count(c.n);

const nothing = (): void => undefined;
/** The view of a list that the page has read in its own way, and that has no further pages. */
export const plainView = (
  rows: readonly unknown[],
  state: 'all' | 'reading' | 'failed',
  retry: () => void = nothing,
): CardView => ({
  ...{ rows, state: state === 'all' && rows.length === 0 ? 'none' : state },
  ...{ isAnswered: state !== 'reading', total: null, minFind: 1 },
  ...{ hasMore: false, more: nothing, retry },
});
