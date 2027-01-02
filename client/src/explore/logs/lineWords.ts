/** A filter of the line in words (T09-029): what its chip and its row say. */
import type { LineAsk, LineKind, LineRow } from '../../editor/lang/logql/lineTexts';
import { tl } from '../../i18n/messages.logPage';

export type Choice = `${LineKind}${'' | '.not'}`;

export const choiceOf = (a: LineAsk): Choice => `${a.kind}${a.not ? '.not' : ''}`;
export const choiceWords = (c: Choice, several: boolean): string =>
  tl(`line.${c}${several ? '.n' : ''}`);

const caseOf = (a: LineAsk): string | null =>
  a.anyCase && a.kind !== 'address' ? tl('line.anyCase') : null;

function wordsIn(a: LineAsk, texts: readonly string[]) {
  const name = choiceWords(choiceOf(a), texts.length > 1);
  const value = texts.join(', ');
  const note = caseOf(a);
  return { name, value, note, all: `${name} ${value}${note === null ? '' : `, ${note}`}` };
}

/** What a row asks as it stands, without the fields that are empty. */
export function askWords(a: LineAsk): string {
  const texts = a.texts.filter((x) => x.text !== '').map((x) => x.text);
  return texts.length === 0 ? tl('line.new') : wordsIn(a, texts).all;
}

/** What a filter of the query says, in the parts of a chip and as a whole. */
export function meaningWords({ ask, hand, source }: LineRow): {
  readonly name: string | null;
  readonly value: string;
  readonly note: string | null;
  readonly all: string;
  /** What it does that its words don't say. */
  readonly why: string | null;
} {
  if (ask === null) {
    const why = tl(`line.hand.${hand ?? 'sign'}`);
    return { name: null, value: source, note: null, all: source, why };
  }
  const isBare = ask.kind !== 'address' && ask.texts.some((x) => x.text === '');
  return {
    ...wordsIn(
      ask,
      ask.texts.map((x) => (x.text === '' ? '""' : x.text)),
    ),
    why: isBare ? tl(ask.not ? 'line.keeps.not' : 'line.keeps') : null,
  };
}
