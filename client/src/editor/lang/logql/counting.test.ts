/** unit:logql-count (T09-027): what is read of a query that counts. */
import { describe, expect, it } from 'vitest';
import { OF_BOARDS } from '../../../test/logqlCounts';
import { chipsOf } from './chips';
import { groupOf, measureOf, readCount, type Part } from './counting';
import { unreadWords } from './countWords';

const only = (text: string): Part => {
  const [part, ...more] = readCount(text).parts;
  if (part === undefined || more.length > 0) throw new Error(text);
  return part;
};

/** What the controls would show, in short. */
function said(text: string): string {
  const { kind, parts, top } = readCount(text);
  const [p] = parts;
  if (kind !== 'count' || p === undefined) return kind;
  const m = measureOf(p, text);
  const number = p.number && ` ${p.number.field}`;
  const group = groupOf(p);
  return [
    `count ${m === null ? '?' : m.of === 'quantile' ? `p${m.at}` : m.of}${number ?? ''}`,
    p.number !== null && p.number.as !== 'number' && p.number.as !== null && ` ${p.number.as}`,
    p.across !== null && (p.across.fn !== 'sum' || group === null) && ` across ${p.across.fn}`,
    group !== null && ` ${group.how} ${group.names.join()}`.trimEnd(),
    top !== null && ` ${top.which} ${top.n}`,
  ]
    .filter((s) => s !== false)
    .join('');
}

describe('unit:logql-count reading', () => {
  it('has the queries of boards', () => {
    expect(OF_BOARDS.length).toBeGreaterThanOrEqual(60);
  });

  it.each(OF_BOARDS)('$text', ({ said: want, text }) => {
    expect(said(text)).toBe(want.trim());
  });

  it('reads the lines in it as it reads them alone, in their places', () => {
    const lines = '{app="a", b!="c"} |= "x" | json | s="5", t>3';
    const text = `60 * sum(rate(${lines} [5m]))`;
    const own = chipsOf(only(text).lines);
    expect(own.map((c) => text.slice(c.from, c.to))).toEqual(
      chipsOf(lines).map((c) => lines.slice(c.from, c.to)),
    );
    expect(own.map((c) => c.words)).toEqual(chipsOf(lines).map((c) => c.words));
  });

  it('shows the lines of both sides', () => {
    const { parts } = readCount('sum(rate({app="a"} |= "x" [5m])) / sum(rate({app="b"}[5m]))');
    expect(parts.map((p) => chipsOf(p.lines).map((c) => c.words))).toEqual([
      ['app is a', 'contains “x”'],
      ['app is b'],
    ]);
  });

  it('keeps apart what a count needs and what a person asked for', () => {
    const text =
      'sum(avg_over_time({a="b"} | json | keep x, n | drop __error__ | keep n | unwrap n | __error__="" | n > 5 [5m]))';
    const { lines, guard, clean, after } = only(text);
    const at = (s: { from: number; to: number } | null | undefined) =>
      s ? text.slice(s.from, s.to) : null;
    expect(lines.stages.map(at)).toEqual(['| json', '| keep x, n']);
    expect([at(guard), at(clean), after.map(at)]).toEqual([
      '| drop __error__ | keep n',
      '| __error__=""',
      ['| n > 5'],
    ]);
    // A `keep` alone is a person's.
    for (const own of [
      'sum(rate({a="b"} | json | keep x [5m]))',
      'sum(rate({a="b"} | json | drop __error__ | keep x [5m]))',
      'avg_over_time({a="b"} | json | keep x, n | unwrap n [5m])',
    ]) {
      expect(only(own).guard?.keep ?? null).toBeNull();
      expect(only(own).lines.stages.map((s) => 'name' in s && s.name)).toContain('keep');
    }
    expect(
      only('sum by (x) (rate({a="b"} | json | drop __error__ | keep x [5m]))').guard?.keep,
    ).not.toBeNull();
  });

  it('marks the place where reading ends', () => {
    const at = (text: string) => {
      const r = readCount(text);
      return text.slice(r.at.from, r.at.to);
    };
    expect(at('sum(rate({a="b"}[5m])')).toBe('(');
    expect(at('sum(rate({a="b"}[5m])))')).toBe(')');
    expect(at('sum(rate({a="b"}[5m])) # x')).toBe('#');
    expect(at('sum(rate({a="b}[5m]))')).toBe('"b}[5m]))');
    expect(at('sum(rate({a="b"}[5m] | json))')).toBe('|');
  });

  it.each([
    ['sum(rate({a="b"} |= "x" [5m]))', null],
    ['sum(rate({a="b"} | c="d" [5m]))', null],
    [
      'sum(rate({a="b"} | json [5m]))',
      'If a single line can’t be read, the source refuses this count.',
    ],
    [
      'sum(rate({a="b"} | c > 5 [5m]))',
      'If a single line can’t be read, the source refuses this count.',
    ],
    [
      'sum(rate({a="b"} | json | drop __error__ [5m]))',
      'Lines that can’t be read are counted too.',
    ],
    [
      'sum(rate({a="b"} | json | drop __error__ | c="d" [5m]))',
      'Lines that can’t be read are counted too.',
    ],
    ['sum(rate({a="b"} | json | __error__="" [5m]))', 'Lines that can’t be read are left out.'],
    ['sum(rate({a="b"} | json | __error__!="JSONParserErr" [5m]))', null],
    [
      'sum(rate({a="b"} | json | __error__!="" [5m]))',
      'If a single line can’t be read, the source refuses this count.',
    ],
    ['sum(rate({a="b"} | json | __error__="" | c > 5 | drop __error__ [5m]))', null],
    [
      'avg_over_time({a="b"} | unwrap n | n > 5 [5m])',
      'If a single line can’t be read, the source refuses this count.',
    ],
    ['avg_over_time({a="b"} | unwrap n | __error__!="x" [5m])', null],
    [
      'avg_over_time({a="b"} | unwrap n [5m])',
      'If a single line can’t be read, the source refuses this count.',
    ],
    [
      'avg_over_time({a="b"} | unwrap n | __error__="" [5m])',
      'Lines without a number in n are left out.',
    ],
  ])('says what becomes of lines it can’t read: %s', (text, words) => {
    expect(unreadWords(only(text))).toBe(words);
  });
});
