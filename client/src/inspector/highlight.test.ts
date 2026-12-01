// unit:inspector-highlight (owner decision 2026-12-01, T25 §4.4): the query block's tokens and the
// log line's marks.
import { describe, expect, it } from 'vitest';
import { highlightQuery, lineFilterTerms, markLine, type TokenKind } from './highlight';

const kinds = (q: string, kind: TokenKind): string[] =>
  highlightQuery(q)
    .filter((t) => t.kind === kind)
    .map((t) => t.text);

describe('unit:inspector-highlight', () => {
  it('a LogQL query: labels, values, regexes and operators; the tokens join back', () => {
    const q = '{namespace=~".+", pod="a"} |= "timeout" |~ "(?i)(error|warn)" | json';
    expect(
      highlightQuery(q)
        .map((t) => t.text)
        .join(''),
    ).toBe(q);
    expect(kinds(q, 'label')).toEqual(['namespace', 'pod']);
    expect(kinds(q, 'regex')).toEqual(['".+"', '"(?i)(error|warn)"']);
    expect(kinds(q, 'string')).toEqual(['"a"', '"timeout"']);
    expect(kinds(q, 'op')).toEqual(['=~', '=', '|=', '|~', '|']);
    expect(kinds(q, 'keyword')).toEqual(['json']);
  });

  it('a PromQL query: functions, grouping labels, numbers and durations', () => {
    const q = 'sum by (verb, code) (rate(http_requests_total{job!="x"}[5m])) > 0.5';
    expect(
      highlightQuery(q)
        .map((t) => t.text)
        .join(''),
    ).toBe(q);
    expect(kinds(q, 'func')).toEqual(['sum', 'rate']);
    expect(kinds(q, 'keyword')).toEqual(['by']);
    expect(kinds(q, 'label')).toEqual(['verb', 'code', 'job']);
    expect(kinds(q, 'number')).toEqual(['5m', '0.5']);
    expect(kinds(q, 'text').join('').trim()).toContain('http_requests_total');
  });

  it('an unterminated string and stray characters still split and join back', () => {
    for (const q of ['{a="b', '@#$ x', '', 'a\\"b']) {
      expect(
        highlightQuery(q)
          .map((t) => t.text)
          .join(''),
      ).toBe(q);
    }
  });

  it('the line filter literals of a LogQL query', () => {
    expect(lineFilterTerms('{a="b"} |= "time out" |= `x\\y` |~ "re" != "no"')).toEqual([
      'time out',
      'x\\y',
    ]);
    expect(lineFilterTerms('{a="b"} |= "say \\"hi\\""')).toEqual(['say "hi"']);
    expect(lineFilterTerms('up')).toEqual([]);
  });

  it("marks the query's literals and the level's whole words, and joins back", () => {
    const line = 'ERROR: request timeout after 3 errors; terror is not a word here';
    const runs = markLine(line, 'error', ['request']);
    expect(runs.map((r) => r.text).join('')).toBe(line);
    expect(runs.filter((r) => r.marked).map((r) => r.text)).toEqual([
      'ERROR',
      'request',
      'timeout',
      'errors',
    ]);
  });

  it('no level words and no terms: one plain run; the mark count is capped', () => {
    expect(markLine('hello', 'info', [])).toEqual([{ text: 'hello', marked: false }]);
    expect(markLine('hello', null, [])).toEqual([{ text: 'hello', marked: false }]);
    const many = 'err '.repeat(100);
    const runs = markLine(many, 'error', [], 8);
    expect(runs.filter((r) => r.marked)).toHaveLength(8);
    expect(runs.map((r) => r.text).join('')).toBe(many);
  });
});
