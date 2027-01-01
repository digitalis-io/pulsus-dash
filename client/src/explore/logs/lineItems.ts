/**
 * The rows of texts in the lines as they are on the page (T09-029): those of the query, with what is being changed in them and
 * isn't run yet, and one that isn't in the query yet.
 */
import { faultOf } from '../../editor/lang/logql/faults';
import type { LineAsk, LineRow } from '../../editor/lang/logql/lineTexts';

export interface LineItem {
  readonly id: number;
  /** Null for a new one. */
  readonly row: LineRow | null;
  /** What it asks with the changes that aren't run; null without any. */
  readonly draft: LineAsk | null;
}

export interface LineItems {
  readonly rows: readonly LineRow[];
  readonly items: readonly LineItem[];
  readonly next: number;
  /** One that was taken out: of two alike it is this one that goes. */
  readonly gone?: number;
}

export const NO_ITEMS: LineItems = { rows: [], items: [], next: 0 };

/** The rows after the text has changed. Each stays the same one, with what is typed in it, where its filter stays. */
export function follow(
  s: LineItems,
  rows: readonly LineRow[],
  slot: number,
  /** A new row looks at a line that was changed before it. */
  isNewChanged = false,
): LineItems {
  const old = s.items.filter((i) => i.row !== null && i.id !== s.gone);
  const fresh = s.items.find((i) => i.row === null);
  const kept = (i: LineItem | undefined, row: LineRow | undefined) =>
    i !== undefined && row !== undefined && i.row?.source === row.source;
  const most = Math.min(old.length, rows.length);
  let head = 0;
  while (head < most && kept(old[head], rows[head])) head++;
  let tail = 0;
  while (tail < most - head && kept(old.at(-1 - tail), rows.at(-1 - tail))) tail++;
  let { next } = s;
  // One more than before is the new row, if that was ready to go.
  let sent = fresh?.draft && ready(fresh.draft, null, isNewChanged) !== null ? fresh : undefined;
  const items = rows.map((row, k): LineItem => {
    const was =
      k < head
        ? old[k]
        : k >= rows.length - tail
          ? old[k - rows.length + old.length]
          : k < old.length - tail
            ? old[k]
            : undefined;
    if (was !== undefined) return { ...was, row, draft: kept(was, row) ? was.draft : null };
    const { id } = sent ?? { id: next++ };
    sent = undefined;
    return { id, row, draft: null };
  });
  if (fresh !== undefined && !items.some((i) => i.id === fresh.id)) items.splice(slot, 0, fresh);
  return { rows, items, next };
}

/** What a row asks for, as it can be run: without fields that were left empty. Null while something in it is wrong. */
export function ready(a: LineAsk, ran: LineAsk | null = null, isChanged = false): LineAsk | null {
  const texts = a.texts
    .map((t) => (a.kind === 'address' ? { ...t, text: t.text.replace(/\s+/g, '') } : t))
    .filter(
      (t) =>
        t.text !== '' ||
        (a.kind !== 'address' && t.was !== undefined && ran?.texts[t.was]?.text === ''),
    );
  const isWrong = texts.some((t) => t.text !== '' && faultOf(a.kind, t.text, isChanged) !== null);
  return texts.length === 0 || isWrong ? null : { ...a, texts };
}
