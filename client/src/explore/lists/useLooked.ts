/**
 * A list with what somebody types into its search (SRF-091): the rows in hand are narrowed at each key, and the source is
 * asked for others once the keys rest. What was found before stays as long as it has the words; when the answer comes the best
 * go first, once, and further pages only add rows at the end.
 */
import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useRested } from './rest';
import {
  askList,
  KEEP,
  keyOf,
  nameOf,
  useList,
  type ListAsk,
  type Listed,
  type ListScope,
  type ListState,
  type ListView,
} from './useList';

export interface Looked<T, R> extends Omit<ListView<R>, 'pages'> {
  /** The list without the words. */
  readonly base: ListView<T>;
}

export interface Look<T, R> {
  readonly words: string;
  readonly enabled: boolean;
  /** Those that have the words, the best first; all of them without words. */
  readonly pick: (rows: readonly T[], words: string) => readonly R[];
  /** What the source is asked for, which looks for one piece of text. */
  readonly term?: (words: string) => string;
  /** Other words for it, looked for as well where that costs the source nothing. */
  readonly alike?: (term: string) => readonly string[];
}

const nothing = (): void => undefined;
/** Rows for each of the other words. */
const MOST_ALIKE = 200;

export function useLooked<K extends ListAsk['kind'], R>(
  s: ListScope,
  ask: ListAsk & { readonly kind: K },
  o: Look<Listed[K], R>,
): Looked<Listed[K], R> {
  type T = Listed[K];
  const { enabled, pick } = o;
  const words = o.words.trim();
  const rested = useRested(words, words === '');
  const base = useList(s, ask, { enabled });
  const term = o.term?.(rested) ?? rested;
  const asks =
    enabled && rested !== '' && !base.isHere && (base.isAnswered || base.rows.length > 0);
  const isShort = Array.from(term).length < base.minFind;
  const found = useList(s, ask, { find: term, enabled: asks && !isShort });
  const others = asks && base.state === 'all' ? (o.alike?.(term) ?? []) : [];
  const also = useQuery({
    ...KEEP,
    queryKey: keyOf(s, 'alike', ask, others.join('\n')),
    enabled: others.length > 0,
    queryFn: async ({ signal }) => {
      const pages = [];
      for (const find of others)
        pages.push(await askList(s, ask, { find, limit: MOST_ALIKE }, signal));
      return {
        rows: pages.flatMap((p): readonly T[] => p.items),
        isCut: pages.some((p) => p.next !== undefined || p.listed === 'some'),
      };
    },
  });
  const nOthers = others.length;
  const { isPending } = also;
  const more = nOthers === 0 ? undefined : also.data;

  // What was found of this list stays while another text is looked for: each row is tried by the words as they are now.
  const about = keyOf(s, 'list', ask).join('|');
  const first = found.pages[0];
  const [pool, setPool] = useState({ about, first, more });
  const isNew = first !== undefined && (pool.first !== first || pool.more !== more);
  if (pool.about !== about || isNew) setPool({ about, first, more });

  return useMemo(() => {
    const names = new Set<string>();
    const rows: R[] = [];
    const add = (...all: readonly (readonly T[] | undefined)[]) => {
      const isNew = (x: T) => !names.has(nameOf(x)) && names.add(nameOf(x)).size > 0;
      rows.push(...pick(all.flatMap((x) => x ?? []).filter(isNew), words));
    };
    if (words === '') {
      for (const page of base.pages) add(page);
      return { ...base, rows, base };
    }
    const mine = pool.about === about ? pool : undefined;
    add(base.rows, mine?.first, mine?.more?.rows);
    const isRested = rested === words;
    if (isRested) for (const page of found.pages.slice(1)) add(page);
    const view = { ...found, rows, base };
    const end: ListState = rows.length === 0 ? 'none' : 'all';
    if (base.isHere) return { ...view, state: end, isHere: true, isAnswered: true };
    // What there is further is of the text before.
    if (!isRested || !asks) {
      const still = { hasMore: false, more: nothing, isHere: false, isAnswered: false };
      return { ...view, ...still, state: 'reading', total: null };
    }
    if (isShort) {
      const state = base.state === 'all' ? 'some' : base.state;
      return { ...view, state, isHere: false, isAnswered: true, minFind: base.minFind };
    }
    const isAnswered = found.isAnswered && (nOthers === 0 || !isPending);
    const isCut = more?.isCut === true;
    const isHere = found.isHere && !isCut;
    const state = !isAnswered
      ? 'reading'
      : found.state !== 'all' && found.state !== 'none'
        ? found.state
        : isHere
          ? end
          : found.isHere
            ? 'some'
            : 'all';
    return { ...view, state, isHere, isAnswered };
  }, [base, found, pool, about, more, nOthers, isPending, words, rested, pick, asks, isShort]);
}
