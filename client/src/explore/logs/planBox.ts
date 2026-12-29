/**
 * What to do with the search box when Enter is pressed (SRF-081): the edits for what was understood, and what stays in the
 * box because it asks for something, waits for the fields, or can't be used. Nothing typed is dropped in silence.
 */
import { boxNotice, readBox, type BoxItem, type KnownFields } from '../../editor/lang/logql/box';
import type { Edit } from '../../editor/lang/logql/edit';

export interface Notice {
  readonly text: string;
  /** Names to put in place of the one that was typed, when there are some like it. */
  readonly near: readonly string[];
  /** The name that was typed. */
  readonly name: string | null;
}

export type BoxPlan =
  /** The box holds a whole query. */
  | { readonly kind: 'query'; readonly text: string }
  | {
      readonly kind: 'edits';
      readonly edits: readonly Edit[];
      /** What stays in the box. */
      readonly rest: string;
      readonly notices: readonly Notice[];
      /** Some of the rest can be read once the fields are known. */
      readonly waits: boolean;
    };

/** Words that ask something of the person, or can't be used: they stay to be changed. */
const STAYS: ReadonlySet<BoxItem['as']> = new Set([
  'unknown',
  'no-value',
  'no-fields',
  'no-range',
  'conflict',
]);

/**
 * `known`: null while the fields are being read. `labelsOnly`: there is no query yet, so only labels are known, and a name
 * that is none of them may still be a field.
 */
export function planBox(text: string, known: KnownFields | null, labelsOnly = false): BoxPlan {
  const read = readBox(text, known);
  if (read.kind === 'query') return read;
  const waiting = (i: BoxItem): boolean =>
    i.as === 'no-fields' ||
    (labelsOnly &&
      (i.as === 'unknown' ||
        (i.as === 'text' && (i.because === 'no-field' || i.because === 'no-number'))));
  const waits = read.items.some(waiting);
  const stays = (i: BoxItem) => STAYS.has(i.as) || waiting(i);
  const source = (them: readonly BoxItem[]) =>
    them.map((i) => text.slice(i.from, i.to).trim()).join(' ');
  const rest = read.items.filter(stays);
  let { edits } = read;
  if (labelsOnly && waits) {
    // Without the words that wait: they may be fields, and are no text until that is known.
    const again = readBox(source(read.items.filter((i) => !stays(i))), known);
    edits = again.kind === 'search' ? again.edits : [];
  }
  const notices = read.items
    .filter((i) => !waiting(i))
    .flatMap((i): Notice[] => {
      const said = boxNotice(i);
      if (said === null) return [];
      const near = i.as === 'unknown' || i.as === 'text' ? i.near : [];
      return [{ text: said, near, name: 'name' in i ? i.name : null }];
    });
  if (read.notice !== null) notices.unshift({ text: read.notice, near: [], name: null });
  return { kind: 'edits', edits, rest: source(rest), notices, waits };
}
