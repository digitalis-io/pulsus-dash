import { describe, expect, it } from 'vitest';
import type { BoardVariable } from '../api/types';
import { ApiError } from '../api/types';
import { resolveVariables, type VariableList, type VarState } from './resolveVariables';
import { pickedWords, shownText, shownTitle } from './shownTitle';

const ready = (...values: string[]): VarState => ({
  kind: 'ready',
  value: { values },
  display: '',
  selection: { values },
});
const show = (title: string, states: Readonly<Record<string, VarState>>): string =>
  shownTitle(title, new Map(Object.entries(states)));

const POD: BoardVariable = {
  name: 'pod',
  label: 'Pod',
  kind: 'query',
  query: { lang: 'promql', text: 'label_values(up, pod)' },
  multi: true,
  includeAll: true,
};
/** The title with `$pod` picked as `raw` in the address. */
const picked = (title: string, raw: string[] | null, list?: VariableList): string =>
  shownTitle(
    title,
    resolveVariables(
      [POD],
      new Map(raw === null ? [] : [['pod', raw]]),
      new Map(list === undefined ? [] : [['pod', list]]),
    ),
  );

describe('shown titles (SRF-080)', () => {
  it('one value, several, All', () => {
    expect(picked('Memory of $pod', ['a'])).toBe('Memory of a');
    expect(picked('Memory of $pod', ['a', 'b', 'c'])).toBe('Memory of a, b, c');
    expect(picked('Memory of $pod', ['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe(
      'Memory of a, b, c +4',
    );
    expect(picked('Memory of $pod', ['$__all'])).toBe('Memory of All');
  });

  it('a listed All is All: sent as values, loading, empty or too long (#888 A3f)', () => {
    const of = (list?: VariableList) =>
      shownTitle(
        'Memory of $pod',
        resolveVariables(
          [{ ...POD, allMode: 'listed' }],
          new Map([['pod', ['$__all']]]),
          new Map(list === undefined ? [] : [['pod', list]]),
        ),
      );
    const values = (n: number) => Array.from({ length: n }, (_, i) => String(i));
    expect(of()).toBe('Memory of All');
    for (const n of [0, 2, 201])
      expect(of({ status: 'ready', values: values(n), truncated: false })).toBe('Memory of All');
    expect(of({ status: 'failed', error: null })).toBe('Memory of $pod');
  });

  it('a list that loads, or needs no value yet', () => {
    expect(picked('Memory of $pod', null)).toBe('Memory of …');
    expect(
      picked('Memory of $pod', null, { status: 'ready', values: ['a', 'b'], truncated: false }),
    ).toBe('Memory of a');
  });

  it('as written without a value: unset, failed, waiting, too many, not the board’s', () => {
    const gone = new ApiError('unavailable', 'x');
    expect(picked('$pod', null, { status: 'failed', error: gone })).toBe('$pod');
    expect(picked('$pod', null, { status: 'ready', values: [], truncated: false })).toBe('$pod');
    const many = Array.from({ length: 201 }, (_, i) => `p${String(i)}`);
    expect(picked('$pod', many)).toBe('$pod');
    expect(show('$pod', { pod: { kind: 'waiting', on: 'x' } })).toBe('$pod');
    const other = 'p99 in $__interval, $1, $other, ${other}, ${pod:csv}, US$ 5, $';
    expect(show(other, { pod: ready('a') })).toBe(other);
    // Nothing to read: the reference says more than a gap.
    expect(show('$pod', { pod: ready('') })).toBe('$pod');
    expect(show('$pod', { pod: ready(' \u0000') })).toBe('$pod');
  });

  it('names: braces, neighbours, twice', () => {
    const s = { a: ready('1'), ab: ready('2') };
    expect(show('${a}b $ab $a$ab-$a', s)).toBe('1b 2 12-1');
    // A value is no reference itself.
    expect(show('$a $ab', { a: ready('$ab'), ab: ready('$a') })).toBe('$ab $a');
    expect(show('$a', { a: ready("$& $1 $'") })).toBe("$& $1 $'");
  });

  it('a value is one line of plain text', () => {
    expect(show('$a', { a: ready('x\r\ny\u2028z\u0007w') })).toBe('x y z w');
    expect(show('$a', { a: ready('ab\u202Ecd\u2066ef\u200Fg') })).toBe('ab cd ef g');
    expect(show('$a', { a: ready('<b>x</b>') })).toBe('<b>x</b>');
  });

  it('long values and titles are cut', () => {
    const long = 'x'.repeat(70);
    expect(show('Of $a.', { a: ready(long) })).toBe(`Of ${'x'.repeat(59)}….`);
    expect(show('$a', { a: ready('x'.repeat(60)) })).toBe('x'.repeat(60));
    // The count stays: it is what the cut names don't say.
    const several = show('$a', { a: ready(long, 'b', 'c', 'd', 'e') });
    expect(several).toBe(`${'x'.repeat(56)}… +2`);
    // Whole characters, not halves of them.
    expect(show('$a', { a: ready('🚀'.repeat(70)) })).toBe(`${'🚀'.repeat(59)}…`);
    const whole = show(`${'t'.repeat(190)} $a`, { a: ready('y'.repeat(50)) });
    expect(Array.from(whole)).toHaveLength(200);
    expect(whole).toBe(`${'t'.repeat(190)} ${'y'.repeat(8)}…`);
  });

  it('a title without a variable is itself', () => {
    const plain = ' two  spaces\u202E'.repeat(20);
    expect(show(plain, { a: ready('1') })).toBe(plain);
  });
});

// unit:panel-description (VIZ-152): the same words in a description, and never a part of a name.
describe('a text with variables', () => {
  const text = (s: string, states: Readonly<Record<string, VarState>>): string =>
    shownText(s, new Map(Object.entries(states)));
  const ALL: VarState = {
    kind: 'ready',
    value: { all: '.*' },
    display: 'All',
    selection: { all: true },
  };

  it('is as long as it is', () => {
    const long = `${'word '.repeat(300)}$a`;
    expect(text(long, { a: ready('web') })).toBe(`${'word '.repeat(300)}web`);
  });

  it('has names whole, several as a title has them, and All', () => {
    const name = 'checkout-'.repeat(12);
    expect(text('Of $a.', { a: ready(name) })).toBe(`Of ${name}.`);
    expect(text('$a', { a: ready(name, 'b', 'c', 'd') })).toBe(`${name}, b, c +1`);
    expect(text('$a', { a: ALL })).toBe('All');
    expect(text('$a', { a: { kind: 'loading', selection: { all: true } } })).toBe('All');
  });

  it('stays as written without a value: unset, loading, failed, too many, empty, not the board’s', () => {
    const states: Record<string, VarState> = {
      a: { kind: 'unset' },
      b: { kind: 'loading' },
      c: { kind: 'failed', error: null },
      d: { kind: 'tooMany', selection: { values: ['x'] } },
      e: ready(''),
      f: { kind: 'failed', error: null, newer: true },
    };
    const s = '$a ${b} $c $d $e $f $g $__interval US$ 5';
    expect(text(s, states)).toBe(s);
    expect([...pickedWords(s, new Map(Object.entries(states)))]).toEqual([]);
  });

  it('gives the renderer the words by name', () => {
    const states = new Map<string, VarState>([
      ['a', ready('**b**')],
      ['b', ALL],
      ['c', ready('not named')],
    ]);
    expect([...pickedWords('[$a](https://a.test/${b}) $a', states)]).toEqual([
      ['a', '**b**'],
      ['b', 'All'],
    ]);
  });
});

describe('a typed text (#888)', () => {
  const q: BoardVariable = { name: 'q', label: '', kind: 'text' };
  const states = (raw: string, pattern = false) =>
    resolveVariables([{ ...q, pattern }], new Map([['q', [raw]]]), new Map());

  it('is itself in a title, and "(empty)" when there is none', () => {
    expect(shownTitle('Errors for $q', states('time.out'))).toBe('Errors for time.out');
    expect(shownTitle('Errors for $q', states('a|b', true))).toBe('Errors for a|b');
    expect(shownTitle('Errors for $q', states(''))).toBe('Errors for (empty)');
    expect(shownTitle('Errors for $q', states('', true))).toBe('Errors for (empty)');
  });

  it('a description has nothing in its place, as it may stand in a link', () => {
    expect(shownText('find?q=$q', states(''))).toBe('find?q=');
    expect(pickedWords('$q', states('')).get('q')).toBe('');
  });
});

