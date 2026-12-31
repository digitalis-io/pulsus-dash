import { describe, expect, it } from 'vitest';
import { labelCsv, labelLines, labelTable } from './labelTable';
import type { SeriesRow } from './seriesRows';

const row = (key: string, last: number | null): SeriesRow => ({
  key,
  name: key,
  colourIndex: 0,
  last,
  mean: last,
  max: last,
  min: last,
});
const SERIES = [
  { key: 'a', labels: { __name__: 'up', job: 'web', pod: 'a "1"' } },
  { key: 'b', labels: { __name__: 'up', job: 'web', zone: 'x,y' } },
];

describe('unit:label-table', () => {
  it('columns for what differs, what is shared once, in the order of the rows', () => {
    const t = labelTable([row('b', 2), row('a', null)], SERIES);
    expect(t?.columns).toEqual(['pod', 'zone']);
    expect(t?.shared).toEqual([
      ['__name__', 'up'],
      ['job', 'web'],
    ]);
    expect(t?.rows.map((r) => r.row.key)).toEqual(['b', 'a']);
  });

  it('a series alone has all its labels in columns; without labels there is nothing', () => {
    expect(labelTable([row('a', 1)], SERIES)?.columns).toEqual(['__name__', 'job', 'pod']);
    expect(labelTable([row('c', 1)], [{ key: 'c', labels: {} }])).toBeNull();
    expect(labelTable([], [])).toBeNull();
  });

  it('copies whole series as a query names them, and every label as CSV', () => {
    const t = labelTable([row('b', 2.5), row('a', null)], SERIES);
    if (t === null) throw new Error('no table');
    expect(labelLines(t)).toBe('up{job="web", zone="x,y"}\nup{job="web", pod="a \\"1\\""}');
    expect(labelCsv(t)).toBe(
      '__name__,job,pod,zone,last,mean,max\nup,web,,"x,y",2.5,2.5,2.5\nup,web,"a ""1""",,,,',
    );
  });

  it('says of several queries which one each series is of, also without labels', () => {
    const ofQuery = (key: string) => (key === 'c' ? 'B' : 'A');
    const t = labelTable(
      [row('a', 1), row('c', 2)],
      [...SERIES, { key: 'c', labels: {} }],
      ofQuery,
    );
    if (t === null) throw new Error('no table');
    expect(
      labelLines(t)
        .split('\n')
        .map((l) => l[0]),
    ).toEqual(['A', 'B']);
    expect(labelCsv(t).split('\n')).toEqual([
      'query,__name__,job,pod,last,mean,max',
      'A,up,web,"a ""1""",1,1,1',
      'B,,,,2,2,2',
    ]);
    expect(labelTable([row('c', 2)], [{ key: 'c', labels: {} }], ofQuery)?.rows).toHaveLength(1);
  });
});
