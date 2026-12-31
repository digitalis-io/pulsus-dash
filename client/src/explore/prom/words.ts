/** Conditions on a label in plain words, for its row. */
import type { Matcher } from '../../editor/lang/promql/read';
import type { Asked } from './asked';

const ESCAPED = /\\([\\^$.*+?()[\]{}|/-])/g;
const isPlain = (p: string) => !/[\\^$.*+?()[\]{}|]/.test(p.replace(ESCAPED, ''));
const plain = (p: string) => p.replace(ESCAPED, '$1');

export type PatternHow = 'contains' | 'starts' | 'ends' | 'matches';

/** What a pattern says in words: `.*x.*` contains x; any other matches as it is written. */
export function patternWords(value: string): { readonly how: PatternHow; readonly text: string } {
  const inner = (from: number, to: number) => value.slice(from, value.length - to);
  const forms: readonly [boolean, string, PatternHow][] = [
    [value.startsWith('.*') && value.endsWith('.*'), inner(2, 2), 'contains'],
    [value.endsWith('.*'), inner(0, 2), 'starts'],
    [value.startsWith('.*'), inner(2, 0), 'ends'],
  ];
  for (const [is, text, how] of forms)
    if (is && text !== '' && isPlain(text)) return { how, text: plain(text) };
  return { how: 'matches', text: value };
}

const SAYS: Readonly<Record<PatternHow, readonly [yes: string, no: string]>> = {
  contains: ['contains', 'doesn’t contain'],
  starts: ['starts with', 'doesn’t start with'],
  ends: ['ends with', 'doesn’t end with'],
  matches: ['matches', 'doesn’t match'],
};

/** `=~".*x.*"` as "contains x"; what has no words as it is written. */
export function conditionWords(m: Pick<Matcher, 'op' | 'value' | 'values'>): string {
  const { op, value } = m;
  const not = op.startsWith('!');
  if (value === null) return op;
  if (m.values !== null) {
    if (m.values.length === 1 && m.values[0] === '') return not ? 'is there' : 'is missing';
    const all = m.values.map((v) => (v === '' ? 'missing' : v)).join(', ');
    return not ? `not ${all}` : all;
  }
  const { how, text } = patternWords(value);
  return `${SAYS[how][not ? 1 : 0]} ${text}`;
}

/** All that is asked of a label, in one line. */
export function askedWords(a: Asked): string {
  return [
    a.is.join(', '),
    a.not.length === 0 ? '' : `not ${a.not.join(', ')}`,
    ...a.other.map(conditionWords),
  ]
    .filter((x) => x !== '')
    .join(', ');
}
