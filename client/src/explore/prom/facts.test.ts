// unit:prom-lists: what has been read, for the edits.
import { describe, expect, it } from 'vitest';
import type { Facets } from '../../api/promBrowse';
import { readProm } from '../../editor/lang/promql/read';
import { factsFor, FactStore, KEEP_MS, type FactNeed } from './facts';
import { metricsOf } from './metrics';

const facets = (o: Partial<Facets>): Facets => ({
  series: 9,
  matched: 9,
  complete: true,
  labels: [
    { name: 'x', distinct: 2 },
    { name: 'y', distinct: 2 },
  ],
  ...o,
});
const values = (items: [string, number][], distinct = items.length) => ({
  label: 'x',
  distinct,
  found: items.length,
  items: items.map(([value, series]) => ({ value, series })),
});
const NONE = metricsOf([]);
const Y = { label: 'y', op: '=', value: '1' } as const;
const X = { label: 'x', op: '=', value: 'a' } as const;

describe('unit:prom-lists facts', () => {
  it('a press finds what a list has read, whatever the order of the filters', () => {
    const store = new FactStore();
    store.put(
      { metric: 'm', matchers: [X, Y], label: 'x' },
      facets({
        matched: 4,
        values: values([
          ['a', 4],
          ['b', 2],
        ]),
      }),
    );
    const needs: FactNeed[] = [];
    const f = factsFor(readProm('m{y="1",x="b"}'), store, NONE, needs);
    expect([f.labelsOf('m'), f.seriesWith(0, 'x', 'a'), f.seriesWith(0, 'x', 'gone')]).toEqual([
      ['x', 'y'],
      4,
      0,
    ]);
    expect(needs).toEqual([]);
    // Under y alone nobody has asked.
    expect(f.seriesUnder(0, 'x')).toBeNull();
    expect(needs).toEqual([{ kind: 'facets', ask: { metric: 'm', matchers: [Y] } }]);
    store.put({ metric: 'm', matchers: [Y] }, facets({ matched: 6 }));
    expect(f.seriesUnder(0, 'x')).toBe(6);
  });
  it('a value that isn’t in a cut list isn’t known', () => {
    const store = new FactStore();
    const ask = { metric: 'm', matchers: [], label: 'x' };
    store.put(ask, facets({ values: values([['a', 4]], 40) }));
    const needs: FactNeed[] = [];
    const f = factsFor(readProm('m'), store, NONE, needs);
    expect(f.seriesWith(0, 'x', 'z')).toBeNull();
    expect(needs).toEqual([{ kind: 'facets', ask: { ...ask, only: ['z'] } }]);
    store.put({ ...ask, only: ['z'] }, facets({ values: values([['z', 0]], 40) }));
    expect([f.seriesWith(0, 'x', 'z'), f.seriesWith(0, 'x', 'a')]).toEqual([0, 4]);
  });
  it('no number of a part of the series counts, nor an old one', () => {
    let now = 0;
    const store = new FactStore(() => now);
    const [s] = readProm('m').selectors;
    if (s === undefined) throw new Error('no selector');
    const ask = { metric: 'm', matchers: [], label: 'x' };
    store.put(ask, facets({ complete: false, values: values([['a', 4]]) }));
    expect([store.labelsOf('m')?.length, store.seriesWith(s, 'x', 'a')]).toEqual([2, null]);
    store.put(ask, facets({ values: values([['a', 4]]) }));
    expect(store.seriesWith(s, 'x', 'a')).toBe(4);
    now = KEEP_MS;
    expect([store.labelsOf('m'), store.seriesWith(s, 'x', 'a')]).toEqual([null, null]);
  });
  it('two sides: the values they share, of labels both have', () => {
    const store = new FactStore();
    const r = readProm('m{y="1"} / n');
    const needs: FactNeed[] = [];
    const f = factsFor(r, store, NONE, needs);
    expect(f.shared('x', 0, 1)).toBeNull();
    const [need] = needs;
    if (need?.kind !== 'pairing') throw new Error('no pairing');
    expect(need.ask).toEqual({ metric: 'm', matchers: [Y], with: { metric: 'n', matchers: [] } });
    const shared = [{ label: 'x', both: 1, left: 2, right: 3 }];
    store.putPairing(need.ask, { shared, differ: ['y'] });
    expect(f.shared('x', 0, 1)).toMatchObject({ both: 1, left: 2, right: 3 });
    expect(f.shared('y', 0, 1)).toEqual({ both: 0, left: 0, right: 0 });
    expect(f.oneValue('x', 0, 1)).toBeNull();
  });
});
