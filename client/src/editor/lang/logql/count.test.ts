import { describe, expect, it } from 'vitest';
import { countQuery } from './count';

const count = (text: string, range = '5m', by?: string) => {
  const r = countQuery(text, { range, by });
  return r.ok ? r.text : `refused: ${r.reason}`;
};

describe('unit:logql-reader count', () => {
  it('counts the lines of a query, those that a parser can’t read included', () => {
    expect(count(' {app="shop"} ')).toBe('sum(count_over_time({app="shop"} [5m]))');
    expect(count('{app="shop"} | json | status!="5"', '$__interval')).toBe(
      'sum(count_over_time({app="shop"} | json | status!="5" | drop __error__, __error_details__ | keep pulsus_dash_field [$__interval]))',
    );
    expect(count('{app="shop"} | json', '1h', 'status')).toBe(
      'sum by (status) (count_over_time({app="shop"} | json | drop __error__, __error_details__ | keep status [1h]))',
    );
  });

  it('has one series inside the sum as soon as there are stages', () => {
    const rest = '| drop __error__, __error_details__ | keep pulsus_dash_field';
    for (const stages of ['|= "x"', '| level="error"', '| json | __error__=""']) {
      expect(count(`{app="shop"} ${stages}`)).toBe(
        `sum(count_over_time({app="shop"} ${stages} ${rest} [5m]))`,
      );
    }
  });

  it('refuses what it can’t count for certain', () => {
    expect(count('sum(rate({a="b"}[5m]))')).toBe('refused: metric');
    expect(count('{a="b"} | json | unwrap took')).toBe('refused: metric');
    expect(count('timeout')).toBe('refused: by-hand');
    expect(count('{a="b"} | foo')).toBe('refused: unfinished');
    expect(count('{a="b", foo}')).toBe('refused: unfinished');
    expect(count('{a="b"')).toBe('refused: unfinished');
    expect(count('{a!="b"}')).toBe('refused: needs-label');
    expect(count('')).toBe('refused: needs-label');
    expect(count('{a="b"}', '5')).toBe('refused: number');
    expect(count('{a="b"}', '5m]) or vector(1')).toBe('refused: number');
    expect(count('{a="b"}', '5m', 'a b')).toBe('refused: name');
  });
});
