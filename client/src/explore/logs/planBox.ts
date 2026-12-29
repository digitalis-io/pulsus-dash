/**
 * What to do with the search box when Enter is pressed (SRF-081): the edits for what was understood, and what stays in the
 * box because it asks for something, waits for the fields, or can't be used. Nothing typed is dropped in silence.
 */
import { boxNotice, readBox, type BoxItem, type KnownFields } from '../../editor/lang/logql/box';
import { chipsOf } from '../../editor/lang/logql/chips';
import type { Edit } from '../../editor/lang/logql/edit';
import { tl } from '../../i18n/messages.logPage';

export interface Notice {
  readonly text: string;
  /** Names to put in place of the one that was typed, when there are some like it. */
  readonly near: readonly string[];
  /** The name that was typed. */
  readonly name: string | null;
  /** The word it is about, as it was typed. */
  readonly word?: string;
  /** The query looks for the word as text now: what stands in it, and whether it is left out. */
  readonly asText?: { readonly text: string; readonly not: boolean };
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
  // Without lines to look at, a word like `status:500` is neither a field nor certainly none: it isn't used.
  const untold = (i: BoxItem): boolean =>
    known?.noLines === true &&
    !waiting(i) &&
    (i.as === 'unknown' || (i.as === 'text' && i.because === 'no-field'));
  const stays = (i: BoxItem) => STAYS.has(i.as) || waiting(i) || untold(i);
  const source = (them: readonly BoxItem[]) =>
    them.map((i) => text.slice(i.from, i.to).trim()).join(' ');
  const rest = read.items.filter(stays);
  let { edits } = read;
  if ((labelsOnly && waits) || read.items.some(untold)) {
    // Without these words: they may be fields, and are no text until that is known.
    const again = readBox(source(read.items.filter((i) => !stays(i))), known);
    edits = again.kind === 'search' ? again.edits : [];
  }
  const notices = read.items
    .filter((i) => !waiting(i))
    .flatMap((i): Notice[] => {
      if (untold(i) && 'name' in i) {
        return [{ text: tl('box.noLines', { field: i.name ?? '' }), near: [], name: null }];
      }
      const said = boxNotice(i);
      if (said === null) return [];
      const near = i.as === 'unknown' || i.as === 'text' ? i.near : [];
      const word = text.slice(i.from, i.to).trim();
      const asText = i.as === 'text' ? { asText: { text: i.text, not: i.not } } : {};
      return [{ text: said, near, name: 'name' in i ? i.name : null, word, ...asText }];
    });
  if (read.notice !== null) notices.unshift({ text: read.notice, near: [], name: null });
  return { kind: 'edits', edits, rest: source(rest), notices, waits };
}

/**
 * The edits that put `name` in place of the one that was typed, in a query that looks for the word as text: that filter goes
 * and the one on the field comes, in one step. Null when the word can't be read as a filter with it.
 */
export function insteadOfText(
  query: string,
  { name: typed, word, asText }: Notice,
  name: string,
  known: KnownFields | null,
): readonly Edit[] | null {
  if (typed === null || word === undefined || asText === undefined) return null;
  const plan = planBox(word.replace(typed, name), known);
  if (plan.kind !== 'edits' || plan.edits.length === 0 || plan.rest !== '') return null;
  const chip = chipsOf(query).find(
    (c) => c.kind === 'text' && c.not === asText.not && c.values?.includes(asText.text) === true,
  );
  if (chip === undefined) return plan.edits;
  const values = (chip.values ?? []).filter((v) => v !== asText.text);
  return [{ do: 'replace', at: chip, values }, ...plan.edits];
}
