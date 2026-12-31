// unit:prom-several, the queries and which is in hand (SRF-030, T09 §4.9).
import { describe, expect, it } from 'vitest';
import type { PromAsks } from '../../state/promParams';
import {
  asksOf,
  Hand,
  handAfter,
  isAlone,
  nextLetter,
  NOTHING,
  wholeOf,
  withHidden,
  without,
  withQuery,
  withRaw,
  withText,
} from './asks';

/** `B:x` is query B with the text x; without a letter they are A, B and so on. */
const of = (...all: string[]): PromAsks => ({
  queries: all.map((x, i) => ({
    letter: x[1] === ':' ? (x[0] ?? '') : 'ABCDEF'.charAt(i),
    text: x[1] === ':' ? x.slice(2) : x,
    raw: false,
    hidden: false,
  })),
  cmp: null,
  line: null,
});
const letters = (a: PromAsks) => a.queries.map((x) => x.letter).join('');

describe('unit:prom-several the query in hand', () => {
  it.each([
    ['one came', of('a'), of('a', 'b'), 0, 1],
    ['the same once more', of('a'), of('a', 'a'), 0, 1],
    ['one changed that wasn’t in hand', of('a', 'b'), of('a', 'c'), 0, 1],
    ['the one in hand went', of('a', 'b', 'c'), of('A:a', 'C:c'), 1, 1],
    ['the last went', of('a', 'b'), of('a'), 1, 0],
    ['one before it went', of('a', 'b', 'c'), of('B:b', 'C:c'), 2, 1],
    ['one after it went', of('a', 'b', 'c'), of('a', 'b'), 0, 0],
    ['one came back in between', of('A:a', 'C:c'), of('a', 'b', 'c'), 1, 1],
    ['only the limit changed', of('a', 'b'), { ...of('a', 'b'), line: 5 }, 1, 1],
    ['another one was hidden', of('a', 'b'), withHidden(of('a', 'b'), 1, true), 0, 0],
  ])('%s', (_, was, to, at, want) => {
    expect(handAfter(was, to, at)).toBe(want);
  });

  it('letters stay; a new one gets the next, then the first that is free', () => {
    expect(without(of('a', 'b', 'c'), 0)).toEqual(of('B:b', 'C:c'));
    expect(without(of('a'), 0)).toEqual(NOTHING);
    const grown = ['x', 'y', 'z', 'v', 'w'].reduce(
      (a, text) => withQuery(a, { text }),
      of('B:b', 'C:c'),
    );
    expect(letters(withQuery(of('B:b', 'C:c'), { text: '' }))).toBe('BCD');
    expect(letters(grown)).toBe('ABCDEF');
    expect(grown.queries[0]?.text).toBe('v');
    expect([nextLetter(grown), withQuery(grown, { text: 'no' })]).toEqual([null, grown]);
  });

  it('only the first one alone needs no letter', () => {
    expect([of('a'), of('B:b'), of('a', '')].map((a) => isAlone(a.queries))).toEqual([
      true,
      false,
      false,
    ]);
    expect(isAlone(withHidden(of('a'), 0, true).queries)).toBe(false);
  });

  it('a counter that is drawn as it is stays so while it stands alone', () => {
    const a = withRaw(of('a_total', 'b'), 0);
    expect(withText(a, 0, 'a_total{x="1"}').queries[0]?.raw).toBe(true);
    expect(withText(a, 0, 'sum(a_total)').queries[0]?.raw).toBe(false);
    expect(withText(a, 1, 'c').queries[0]?.raw).toBe(true);
  });

  it('all of it is one text for Undo', () => {
    const a = { ...withQuery(of('a "x"'), { text: 'b' }), cmp: '1d', line: 0.5 };
    expect(asksOf(wholeOf(a))).toEqual(a);
    const hand = new Hand();
    hand.moved(wholeOf(of('a "x"')), wholeOf(a));
    expect([hand.get(), hand.textOf(wholeOf(a))]).toEqual([1, 'b']);
    // What is drawn of the one before stays about its own.
    expect(hand.at(wholeOf(of('a "x"', 'z')))).toBe(1);
    hand.moved(wholeOf(a), wholeOf(of('b')));
    expect([hand.at(wholeOf(a)), hand.at(wholeOf(of('b')))]).toEqual([1, 0]);
    hand.moved(wholeOf(of('b')), wholeOf(a));
    hand.set(1, wholeOf(a));
    expect(asksOf(hand.withText(wholeOf(a), 'c')).queries.map((x) => x.text)).toEqual([
      'a "x"',
      'c',
    ]);
  });

  it('another tenant begins with its first query, and a place that isn’t there is the last', () => {
    const [three, one] = [wholeOf(of('a', 'b', 'c')), wholeOf(of('x'))];
    const hand = new Hand();
    hand.set(2, three);
    expect(hand.withText(one, 'y')).toBe(wholeOf(of('y')));
    hand.begin(three);
    expect([hand.get(), hand.at(three), hand.textOf(three)]).toEqual([0, 0, 'a']);
  });
});
