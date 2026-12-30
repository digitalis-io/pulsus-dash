// unit:log-page rail (SRF-035): the order of the fields, how each is shown, and honest counts.
import { describe, expect, it } from 'vitest';
import type { LogField, LogFieldsResult, LogSample } from '../../api/logFields';
import { chipsOf } from '../../editor/lang/logql/chips';
import {
  countText,
  findFields,
  inOrder,
  railOf,
  shortCount,
  shownAs,
  shownCount,
  endsOf,
  inTwo,
} from './rail';

const sample = (o: Partial<LogSample> = {}): LogSample => ({
  lines: 1000,
  total: 48_210,
  exact: false,
  reads: 4,
  missed: 0,
  partial: 0,
  ...o,
});
const field = (name: string, o: Partial<LogField> = {}): LogField => ({
  name,
  source: 'line',
  parsers: ['json'],
  type: 'string',
  lines: 1000,
  distinct: 2,
  values: [
    { value: 'a', lines: 600 },
    { value: 'b', lines: 400 },
  ],
  ...o,
});
const answer = (fields: LogField[], o: Partial<LogFieldsResult> = {}): LogFieldsResult => ({
  sample: sample(),
  level: { field: 'detected_level', source: 'metadata', parsers: [], lines: 1000 },
  fields,
  moreFields: false,
  ...o,
});
const names = (fs: readonly { name: string }[]) => fs.map((f) => f.name);

describe('unit:log-page rail', () => {
  it('puts the level first, then the useful fields, and the rest last', () => {
    const rail = railOf(
      answer([
        field('status'),
        field('rare', { lines: 199 }),
        field('one', { distinct: 1 }),
        field('level'),
        field('detected_level', { source: 'metadata', parsers: [] }),
      ]),
      [],
    );
    // The level is the field that the server names, not the one that is called so.
    expect(rail.map((f) => [f.name, f.field.name, f.twin])).toEqual([
      ['level', 'detected_level', false],
      ['status', 'status', false],
      ['rare', 'rare', false],
      ['one', 'one', false],
      // Two fields called level side by side would puzzle.
      ['level', 'level', true],
    ]);
  });

  it('opens the first four that have a list, and every field keeps its place and state', () => {
    const of = (names: readonly string[], text = '{app="x"}') =>
      railOf(
        answer(names.map((n) => field(n, n.startsWith('id') ? { distinct: 99 } : {}))),
        chipsOf(text),
      );
    const first = shownAs(of(['id', 'a', 'b', 'c', 'd', 'e']), null);
    expect([...first.open]).toEqual(['line a', 'line b', 'line c', 'line d']);
    // Asked of, `e` would come first; `new` follows the others.
    const next = of(['new', 'e', 'a'], '{app="x"} | json | e="1"');
    const then = shownAs(next, first);
    expect(names(inOrder(next, then.order))).toEqual(['a', 'e', 'new']);
    expect(then.open).toBe(first.open);
    expect(shownAs(next, then)).toBe(then);
    // Nothing in common: from the start again.
    expect(shownAs(of(['x', 'y']), then).order).toEqual(['line x', 'line y']);
  });

  it('numbers with many values are a range, texts with many have no list', () => {
    const rail = railOf(
      answer([
        field('status', { type: 'int', distinct: 12 }),
        field('took', { type: 'duration', distinct: 13 }),
        field('id', { distinct: 51 }),
        field('empty', { values: [] }),
      ]),
      [],
    );
    expect(rail.map((f) => f.view)).toEqual(['values', 'range', 'many', 'many']);
  });

  it('marks what the query asks, and keeps what it leaves out in the list', () => {
    const chips = chipsOf(
      '{app="x"} | detected_level=~"(?i)error|err" | json | one="a" | status!~"b|c" | took>5',
    );
    const rail = railOf(
      answer([
        field('free'),
        field('status'),
        field('one', { distinct: 1 }),
        field('took', { type: 'int', distinct: 99, min: 1, max: 9 }),
        field('detected_level', {
          source: 'metadata',
          values: [
            { value: 'ERROR', lines: 5 },
            { value: 'info', lines: 5 },
          ],
        }),
      ]),
      chips,
    );
    const of = (name: string) => rail.find((f) => f.field.name === name);
    // What is asked of comes before the others, also with one value left.
    expect(rail.map((f) => f.field.name)).toEqual([
      'detected_level',
      'status',
      'one',
      'took',
      'free',
    ]);
    expect(of('status')?.values).toEqual([
      { value: 'a', lines: 600, asked: null },
      { value: 'b', lines: 400, asked: 'not' },
      { value: 'c', lines: null, asked: 'not' },
    ]);
    expect(of('one')?.values[0]?.asked).toBe('only');
    expect(of('detected_level')?.values).toEqual([
      { value: 'ERROR', lines: 5, asked: 'only' },
      { value: 'info', lines: 5, asked: null },
    ]);
    expect([of('took')?.asked, of('free')?.asked]).toEqual([true, false]);
  });

  it('finds fields by a part of their name, more fields too', () => {
    const rail = railOf(
      answer([
        field('http_status'),
        field('status'),
        field('old_status', { lines: 1 }),
        field('detected_level', { source: 'metadata' }),
      ]),
      [],
    );
    expect(names(findFields(rail, ' STATUS '))).toEqual(['status', 'http_status', 'old_status']);
    expect(findFields(rail, 'detected')[0]?.name).toBe('level');
    expect(findFields(rail, 'xyz')).toEqual([]);
  });

  it('says a count only as well as it is known', () => {
    expect(shownCount(190, sample())).toEqual({ kind: 'about', text: '9,200' });
    expect(shownCount(1, sample())).toEqual({ kind: 'about', text: '48' });
    expect(shownCount(1, sample({ total: 1001 }))).toEqual({ kind: 'about', text: '1' });
    expect(shownCount(700, sample({ total: 133_398 }))).toEqual({ kind: 'about', text: '93k' });
    expect(shownCount(37, sample({ exact: true, lines: 42, total: 42 }))).toEqual({
      kind: 'exact',
      text: '37',
    });
    const { lines, exact, reads, missed, partial } = sample();
    const unknown = { lines, exact, reads, missed, partial };
    expect(shownCount(190, unknown)).toEqual({ kind: 'share', text: '19%' });
    expect(shownCount(2, unknown)).toEqual({ kind: 'share', text: '<1%' });
    expect([9999, 48_210, 1_500_000].map(shortCount)).toEqual(['9,999', '48.2k', '1.5M']);
    expect(countText(48_210)).toBe('48,210');
  });

  it('reads the ends of a range as the query compares them', () => {
    expect(endsOf('{a="1"} | json | took>100 and took<=2.5s | size<10KB', 'took')).toEqual({
      from: { op: '>', value: '100' },
      to: { op: '<=', value: '2.5s' },
    });
    expect(endsOf('{a="1"} | took="5"', 'took')).toEqual({ from: null, to: null });
  });

  it('cuts long names before their ends', () => {
    expect(inTwo('checkout')).toBeNull();
    expect(inTwo('checkout-agent-7bfbf8f66c-x2k9p')).toEqual([
      'checkout-agent-7bfbf8f6',
      '6c-x2k9p',
    ]);
    // The end that others have as well doesn't tell them apart.
    const pods = ['shop/web-7bfbf8f66c-x2k9p:web', 'shop/web-7bfbf8f66c-7bzqd:web'];
    expect(pods.map((v) => inTwo(v, pods)?.[1])).toEqual(['x2k9p:web', '7bzqd:web']);
  });
});
