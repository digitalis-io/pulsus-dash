/** How long the longest texts take (T09-018): 64,000 characters in under 50 ms, whatever they are. */
import { describe, expect, it } from 'vitest';
import { readBox, type KnownFields } from './box';
import { chipsOf } from './chips';
import { editQuery, type Edit, type FieldRef } from './edit';

const LONG = 64_000;
const fill = (head: string, piece: string, tail = '') =>
  head + piece.repeat(Math.floor((LONG - head.length - tail.length) / piece.length)) + tail;

const TEXTS: Readonly<Record<string, string>> = {
  filters: fill('{app="shop"}', ' | a="1"'),
  'filters on many fields':
    '{app="shop"}' + Array.from({ length: 5000 }, (_, k) => ` | f${k}="1"`).join(''),
  chain: fill('{app="shop"} | b="1"', ' and a="1"'),
  alternatives: fill('{app="shop"} | a="1"', ' or a="1"'),
  matchers: fill('{app="shop"', ',a="1"', '}'),
  'line filters': fill('{app="shop"}', '|="x"'),
  'parsers and filters': fill('{app="shop"}', '|json|a=1|keep a'),
  brackets: fill('{app="shop"} | ', '('),
  'brackets in stages': fill('{app="shop"}', '|(('),
  selectors: fill('', '{'),
  pipes: fill('{app="shop"}', '|'),
  comments: fill('{app="shop"}', '#\n'),
  'open quotes': fill('{app="shop"}', '|="\n'),
  escapes: fill('{app="shop"} |= "', '\\x41a', '"'),
  'one list': fill('{app="shop"} | a=~"x', '|y', '"'),
  'one pattern': fill('{app=~"', '(a*)*', '"}'),
  'open brackets in a pattern': fill('{app=~"', '(', '"}'),
  words: fill('', 'ab '),
  'words with colons': Array.from({ length: 6000 }, (_, k) => `na${k}me:1`).join(' '),
  'one word': fill('', 'a'),
  'one name': fill('', 'a', ':1'),
  'many values': fill('a:', 'x,'),
  quotes: fill('', '"a" '),
  backslashes: fill('"', '\\'),
  'open curly brackets after a word': fill('a', '{'),
  'words in curly brackets': fill('a ', '{x '),
  'lines of JSON after a word': fill('a\n', '{"k":"v"}\n'),
  'lines of JSON': fill('', '{"k":"v"}\n'),
  'one long JSON name': fill('{"', 'a'),
  'one field over and over': fill('', 'a:1 -a:2 a:>5 '),
  'many fields over and over': Array.from(
    { length: 4000 },
    (_, k) => `name${1 + (k % 199)}_of_a_field:${k}`,
  ).join(' '),
  'filters after keep': fill('{app="shop"} | keep a |= "y"', ' != "x"'),
  'keeps and filters': fill('{app="shop"}', '|keep a|="x"'),
  minuses: fill('', '-'),
  spaces: fill('', ' '),
};

const field: FieldRef = { name: 'a', source: 'line', parsers: ['json'] };
const EDITS: readonly Edit[] = [
  { do: 'only', field, values: ['2'] },
  { do: 'not', field, values: ['2'] },
  { do: 'range', field, bounds: [{ op: '>=', value: 1 }] },
  { do: 'text', values: ['x', 'y'], not: true },
  { do: 'only', field: { ...field, source: 'label' }, values: ['2'] },
];
const KNOWN: KnownFields = {
  complete: true,
  fields: Array.from({ length: 200 }, (_, k) => ({
    ...field,
    name: k === 0 ? 'a' : `name${k}_of_a_field`,
    type: 'int' as const,
    lines: 1,
    values: [],
  })),
};

/** The best of a few rounds: what the work takes when nothing else runs. */
function best(run: () => unknown): number {
  let ms = Infinity;
  for (let k = 0; k < 8 && (k < 3 || ms > 25); k++) {
    const t = performance.now();
    run();
    ms = Math.min(ms, performance.now() - t);
  }
  return ms;
}

describe('bench:logql-reader', () => {
  it.each(Object.entries(TEXTS))('%s', (_name, text) => {
    const ms = {
      chips: best(() => chipsOf(text)),
      box: best(() => readBox(text, KNOWN)),
      ...Object.fromEntries(
        EDITS.map((e, k) => [`edit ${k} ${e.do}`, best(() => editQuery(text, e))]),
      ),
    };
    expect(Object.entries(ms).filter(([, t]) => t >= 50)).toEqual([]);
  });

  it('puts the words of a long box into a query', () => {
    const r = readBox(TEXTS['words with colons'] ?? '', KNOWN);
    if (r.kind === 'query') throw new Error('taken as a query');
    expect(best(() => editQuery('{app="shop"}', r.edits))).toBeLessThan(50);
  });
});
