/**
 * unit:lane-names-3d (owner decision 2026-11-30; T27 §4.3): the 3D lanes are named as the 2D
 * legend names them (the legend format, or a query's own legend name); without one, by the
 * shortest set of label values that tells the lanes apart, labels equal on every lane dropped,
 * common prefixes and suffixes and ports stripped.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, Labels } from '../data/frames';
import { laneNames, shortNames } from './laneNames';
import { seriesNames } from './legendFormat';

function frame(sets: readonly (Labels & { readonly $name?: string })[]): FrameData {
  return {
    kind: 'series',
    series: sets.map((l, i) => {
      const { $name, ...labels } = l;
      return {
        key: i.toString(16).padStart(16, '0'),
        labels,
        timestamps: new Float64Array([0]),
        values: new Float64Array([1]),
        ...($name === undefined ? {} : { name: $name }),
      };
    }),
  };
}

const DB = ['00', '01', '02'].flatMap((n) =>
  ['insert', 'select'].map((op) => ({
    __name__: 'queries',
    instance: `dev-pulsusdb-${n}`,
    job: 'db',
    series: op,
  })),
);

describe('unit:lane-names-3d', () => {
  it('names a lane by the label values that tell the lanes apart', () => {
    const names = shortNames(DB);
    expect(names[3]).toBe('pulsusdb-01 · select');
    expect(names).toEqual([
      'pulsusdb-00 · insert',
      'pulsusdb-00 · select',
      'pulsusdb-01 · insert',
      'pulsusdb-01 · select',
      'pulsusdb-02 · insert',
      'pulsusdb-02 · select',
    ]);
  });

  it('strips ports and the common prefix and suffix', () => {
    const sets = ['web-a', 'web-b', 'cache-a', 'queue-a'].map((h) => ({
      instance: `dev-${h}.cell-7.zone:9100`,
      job: 'node',
    }));
    expect(shortNames(sets)).toEqual(['web-a', 'web-b', 'cache-a', 'queue-a']);
  });

  it('shortens host names to their first part when the lanes stay apart', () => {
    // Not every lane shares the domain, so the common suffix alone would keep it.
    const sets = ['dev-web-a.cell-7.zone:9100', 'dev-web-b.cell-7.zone:9100', 'ops-db-c:9100'].map(
      (instance) => ({ instance }),
    );
    expect(shortNames(sets)).toEqual(['dev-web-a', 'dev-web-b', 'ops-db-c']);
    // An address keeps its dots; names that would merge keep their domains.
    expect(shortNames([{ i: '10.0.0.1:9100' }, { i: '10.0.0.2:9100' }])).toEqual([
      '10.0.0.1',
      '10.0.0.2',
    ]);
    expect(shortNames([{ i: 'a.one' }, { i: 'a.two' }])).toEqual(['one', 'two']);
    // A host listed with and without its domain keeps both whole; the others still shorten.
    expect(
      shortNames(['db-1', 'db-1.cell-7.zone', 'web-2.cell-7.zone'].map((i) => ({ i }))),
    ).toEqual(['db-1', 'db-1.cell-7.zone', 'web-2']);
  });

  it('keeps only the labels needed to tell the lanes apart', () => {
    // `pod` alone is unique; `node` repeats it.
    const sets = ['a', 'b', 'c'].map((p) => ({ pod: `api-${p}`, node: `n-${p}`, ns: 'prod' }));
    expect(shortNames(sets)).toEqual(['a', 'b', 'c']);
  });

  it('keeps context when only a number would remain', () => {
    expect(
      shortNames([
        { cpu: '0', host: 'h' },
        { cpu: '1', host: 'h' },
      ]),
    ).toEqual(['0', '1']);
    expect(shortNames([{ i: 'disk-1' }, { i: 'disk-2' }])).toEqual(['disk-1', 'disk-2']);
  });

  it('falls back to the full values, then the full label set, when stripping would merge lanes', () => {
    expect(shortNames([{ i: 'a:1' }, { i: 'a:2' }])).toEqual(['a:1', 'a:2']);
    expect(shortNames([{ a: 'x' }, { a: 'x' }])).toEqual(['{a="x"}', '{a="x"}']);
  });

  it('names a single lane by its full label set', () => {
    expect(shortNames([{ __name__: 'up', job: 'a' }])).toEqual(['up{job="a"}']);
  });

  it('uses the legend names when the panel has them', () => {
    const data = frame(DB);
    const legend = seriesNames(data, '{{instance}}/{{series}}');
    const named = laneNames(data, legend);
    expect(named?.get('0000000000000003')).toBe('dev-pulsusdb-01/select');
    // A query's own legend name (a multi-query panel) wins for its series.
    const own = frame([{ $name: 'Reads', a: '1' }, { a: '2' }]);
    const m = laneNames(own, seriesNames(own, null));
    expect(m?.get('0000000000000000')).toBe('Reads');
  });

  it('without legend names, the short names', () => {
    const named = laneNames(frame(DB), null);
    expect(named?.get('0000000000000003')).toBe('pulsusdb-01 · select');
    expect(laneNames({ kind: 'scalar', scalar: { value: 1, timestampMs: 0 } }, null)).toBeNull();
  });
});
