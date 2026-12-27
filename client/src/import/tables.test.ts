/** Tables (#888 M5): transformations as the table's own options, for the queries of each part. */
import { describe, expect, it } from 'vitest';
import type { QueryRef } from '../boards/panelQueries';
import { tablePlan, type TableQuery } from './tables';

const q = (source: string, labels: readonly string[] | null, instant = true): TableQuery => ({
  source,
  labels,
  instant,
});
const t = (id: string, options: object = {}) => ({ id, options });
const join = (byField: string) => t('joinByField', { byField, mode: 'outer' });
function run(raw: object, queries: readonly TableQuery[], refs?: Record<string, QueryRef>) {
  const p = tablePlan(raw as Record<string, unknown>, queries, true, '/p');
  const letters: QueryRef[] = ['A', 'B', 'C', 'D'];
  const map =
    refs ?? Object.fromEntries(queries.slice(0, 4).map((x, i) => [x.source, letters[i] ?? 'A']));
  return {
    options: p.part(new Map(Object.entries(map))),
    unit: p.unit,
    thresholds: p.thresholds,
    // That the source's column of times isn't there is said of most tables.
    codes: p.notes.filter((n) => n.args?.['what'] !== 'column Time').map((n) => n.code),
  };
}

describe('joins', () => {
  it('of two queries by their one label', () => {
    const r = run({ transformations: [join('pod')] }, [q('A', ['pod']), q('B', ['pod'])]);
    expect(r).toMatchObject({ options: { queryType: 'instant', joinBy: ['pod'] }, codes: [] });
  });

  it('of six: each part joins alike and knows only its own columns', () => {
    const qs = ['A', 'B', 'C', 'D', 'E', 'F'].map((s) => q(s, ['pod']));
    const raw = {
      transformations: [
        join('pod'),
        t('organize', { indexByName: { 'Value #F': 0, 'Value #E': 1, pod: 2, 'Value #A': 3 } }),
      ],
    };
    expect(run(raw, qs).options).toEqual({
      queryType: 'instant',
      joinBy: ['pod'],
      columns: [{ field: 'pod' }, { field: 'Value #A' }],
    });
    expect(run(raw, qs, { E: 'A', F: 'B' }).options).toEqual({
      queryType: 'instant',
      joinBy: ['pod'],
      columns: [{ field: 'Value #B' }, { field: 'Value #A' }, { field: 'pod' }],
    });
    // One query left over: no join, and its column has no letter.
    expect(
      run(
        {
          transformations: [join('pod'), t('organize', { indexByName: { 'Value #E': 0, pod: 1 } })],
        },
        qs,
        { E: 'A' },
      ).options,
    ).toEqual({ queryType: 'instant', columns: [{ field: 'Value' }, { field: 'pod' }] });
  });

  it('with a second label that all share: joined by it too, and hidden where the source hides it', () => {
    const qs = [q('A', ['workload', 'kind']), q('B', ['kind', 'workload'])];
    const shown = run(
      { transformations: [join('workload'), t('organize', { excludeByName: { 'kind 2': true } })] },
      qs,
    );
    expect(shown).toMatchObject({ options: { joinBy: ['workload', 'kind'] }, codes: ['joinKey'] });
    expect(shown.options.columns).toBeUndefined();
    const hidden = run(
      {
        transformations: [
          join('workload'),
          t('organize', { excludeByName: { 'kind 1': true, 'kind 2': true } }),
        ],
      },
      qs,
    );
    expect(hidden.options.columns).toEqual([{ field: 'kind', hidden: true }]);
  });

  it('that merges rows says so', () => {
    expect(
      run({ transformations: [join('name')] }, [q('A', ['name']), q('B', ['name', 'role'])]).codes,
    ).toEqual(['joinLost', 'joinMerged']);
    expect(
      run({ transformations: [join('name')] }, [q('A', ['name']), q('B', null)]).codes,
    ).toEqual(['joinMerged']);
    expect(
      run({ transformations: [t('joinByField', { byField: 'name', mode: 'inner' })] }, [
        q('A', ['name']),
        q('B', ['name']),
      ]).codes,
    ).toEqual(['joinInner']);
    expect(
      run({ transformations: [t('seriesToColumns', {})] }, [q('A', ['a']), q('B', ['a'])]).codes,
    ).toEqual(['transformation', 'rowsAfter']);
  });
});

it('merge: joined when the queries have the same labels, else one after another', () => {
  expect(
    run({ transformations: [t('merge')] }, [q('A', ['b', 'a']), q('B', ['a', 'b'])]),
  ).toMatchObject({ options: { joinBy: ['b', 'a'] }, codes: [] });
  expect(run({ transformations: [t('merge')] }, [q('A', ['a']), q('B', ['b'])])).toEqual({
    options: { queryType: 'instant' },
    unit: undefined,
    thresholds: undefined,
    codes: ['rowsAfter'],
  });
  expect(run({ transform: 'table' }, [q('A', ['a']), q('B', ['a'])]).options.joinBy).toEqual(['a']);
});

it('columns: hidden, ordered, sorted under the names they have by then', () => {
  const raw = {
    transformations: [
      t('organize', {
        excludeByName: { Time: true, job: true },
        indexByName: { Value: 0, pod: 1 },
        renameByName: { Value: 'Load', pod: 'Pod' },
      }),
    ],
    options: {
      sortBy: [{ displayName: 'Load', desc: true }, { displayName: 'Load' }],
      footer: { show: true, reducer: ['mean'] },
    },
  };
  const r = run(raw, [q('A', null)]);
  expect(r.options).toEqual({
    queryType: 'instant',
    columns: [{ field: 'Value', footer: 'mean' }, { field: 'pod' }, { field: 'job', hidden: true }],
    sort: [{ field: 'Value', dir: 'desc' }],
  });
  expect(r.codes).toEqual(['columnNames']);
  // A range query's column is that of its reducer.
  expect(
    run(
      {
        transformations: [t('reduce', { reducers: ['max', 'lastNotNull'] })],
        options: { sortBy: [{ displayName: 'Value' }] },
      },
      [q('A', ['a'], false)],
    ).options,
  ).toEqual({ labels: 'name', reducers: ['max', 'last'], sort: [{ field: 'Max', dir: 'asc' }] });
  expect(run({}, [q('A', ['a'], false)]).options).toEqual({ rows: 'time' });
});

it('units: one for the table, or none when the columns differ', () => {
  const unit = (name: string, u: string) => ({
    matcher: { id: 'byName', options: name },
    properties: [{ id: 'unit', value: u }],
  });
  const two = [q('A', ['a']), q('B', ['a'])];
  const raw = (...overrides: object[]) => ({
    fieldConfig: { defaults: { unit: 'bytes' }, overrides },
    transformations: [t('merge')],
  });
  expect(run(raw(), two)).toMatchObject({ unit: { id: 'bytes' }, codes: [] });
  // A count never gets the bytes of its neighbour.
  expect(run(raw(unit('Value #B', 'short')), two)).toMatchObject({
    unit: { id: 'none' },
    codes: ['columnUnits'],
  });
  expect(run(raw(unit('Value #A', 's'), unit('Value #B', 's')), two)).toMatchObject({
    unit: { id: 'seconds' },
    codes: [],
  });
  // By the name that the column got, and by a pattern.
  const renamed = {
    fieldConfig: { defaults: {}, overrides: [unit('Load', 's')] },
    transformations: [t('organize', { renameByName: { Value: 'Load' } })],
  };
  expect(run(renamed, [q('A', ['a'])]).unit).toEqual({ id: 'seconds' });
  const pattern = {
    fieldConfig: {
      defaults: {},
      overrides: [
        {
          matcher: { id: 'byRegexp', options: '/Value.*/' },
          properties: [{ id: 'unit', value: 's' }],
        },
      ],
    },
  };
  expect(run(pattern, [q('A', ['a'])]).unit).toEqual({ id: 'seconds' });
});

it('colours: only when every value column has them, since a table has one set of steps', () => {
  const steps = {
    mode: 'absolute',
    steps: [
      { color: 'green', value: null },
      { color: 'red', value: 80 },
    ],
  };
  const cell = { cellOptions: { type: 'color-text' } };
  const all = run({ fieldConfig: { defaults: { thresholds: steps, custom: cell } } }, [
    q('A', ['a']),
  ]);
  expect(all).toMatchObject({
    options: { columns: [{ field: 'Value', cell: { type: 'colorText' } }] },
    thresholds: { direction: 'above' },
    codes: [],
  });
  const one = {
    matcher: { id: 'byName', options: 'Value #A' },
    properties: [
      { id: 'custom.displayMode', value: 'color-background' },
      { id: 'thresholds', value: steps },
    ],
  };
  const some = run(
    {
      fieldConfig: { defaults: { thresholds: steps }, overrides: [one] },
      transformations: [t('merge')],
    },
    [q('A', ['a']), q('B', ['a'])],
  );
  expect(some.thresholds).toBeUndefined();
  expect(some.codes).toEqual(['columnThresholds']);
  expect(some.options.columns).toBeUndefined();
});

it('grouped, or changed by something else: said', () => {
  const group = t('groupBy', {
    fields: {
      pod: { operation: 'groupby', aggregations: [] },
      Value: { operation: 'aggregate', aggregations: ['max'] },
      job: {},
    },
  });
  expect(run({ transformations: [group] }, [q('A', ['pod', 'job'], false)])).toMatchObject({
    options: { reducers: ['max'], columns: [{ field: 'job', hidden: true }] },
    codes: ['grouped'],
  });
  expect(
    run({ transformations: [t('calculateField'), { ...t('limit'), disabled: true }] }, [
      q('A', ['a']),
    ]).codes,
  ).toEqual(['transformation']);
});
