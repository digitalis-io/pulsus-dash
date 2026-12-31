/** `bench:prom-edit`: a query of 2 kB is read and changed in 4 ms, and no text takes long (T09-020). */
import { describe, expect, it } from 'vitest';
import { madeFacts } from '../../../test/promFacts';
import { METRICS } from '../../../test/promTexts';
import { editProm, type PromEdit } from './edit';
import { readProm } from './read';

const part = 'sum by (p, q) (rate(a_total{x=~"a|b",y!=""}[$__rate_interval] offset 1d))';
const QUERY = Array.from({ length: 28 }, () => part).join(' + ');
const EDITS: readonly PromEdit[] = [
  { do: 'value', label: 'x', value: 'c', not: false },
  { do: 'group', label: 'y', on: true },
  { do: 'add', fn: 'times' },
  { do: 'drop', step: 4 },
];
const best = (f: () => void): number => {
  let least = Infinity;
  for (let k = 0; k < 40; k++) {
    const start = performance.now();
    f();
    least = Math.min(least, performance.now() - start);
  }
  return least;
};

describe('bench:prom-edit', () => {
  it('reads and edits 2 kB at once', () => {
    expect(QUERY.length).toBeGreaterThan(2000);
    const facts = madeFacts(METRICS, QUERY);
    for (const e of EDITS) {
      expect(editProm(QUERY, [e], facts).ok).toBe(true);
      const ms = best(() => editProm(QUERY, [e], facts));

      expect(ms, JSON.stringify(e)).toBeLessThan(4);
    }
  });

  // Most of this is the grammar's own way past mistakes, which the editor goes too.
  const LONG = 60_000;
  const fill = (s: string, join = '') =>
    Array.from({ length: Math.floor(LONG / (s.length + join.length)) }, () => s).join(join);
  it.each([
    ['open brackets', fill('(')],
    ['a chain', fill('a', '+')],
    ['shifts', fill('a offset 1d', '+')],
    ['filters', `a{${fill('x="1"', ',')}}`],
    ['comments', fill('#\n') + 'a'],
    ['comments and a mistake', fill('#\n') + ')'],
    ['variables', fill('$a', '+')],
    ['quotes', fill('"')],
    ['nested calls', fill('rate(')],
    ['signs', `${fill('-')}a`],
  ])('reads %s without end', (_, text) => {
    const start = performance.now();
    readProm(text);
    expect(performance.now() - start).toBeLessThan(1500);
  });
});
