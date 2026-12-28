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
  const of = new Map(Object.entries(map));
  const overrides = p.overrides(of);
  return {
    options: p.part(of),
    ...(overrides.length === 0 ? {} : { overrides }),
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
  expect(r.codes).toEqual([]);
  expect(r.overrides).toEqual([
    { match: { by: 'name', name: 'pod' }, set: { displayName: 'Pod' } },
    { match: { by: 'name', name: 'Value' }, set: { displayName: 'Load' } },
  ]);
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

it('units: one for the table, and a column’s own where it has another', () => {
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
    unit: { id: 'bytes' },
    overrides: [{ match: { by: 'name', name: 'Value #B' }, set: { unit: { id: 'count' } } }],
    codes: [],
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

describe('the columns’ own settings', () => {
  const by = (options: string, properties: Record<string, unknown>, id = 'byName') => ({
    matcher: { id, options },
    properties: Object.entries(properties).map(([k, value]) => ({ id: k, value })),
  });
  const three = ['A', 'B', 'C'].map((s) => q(s, ['pod']));
  const name = (n: string) => ({ by: 'name', name: n });

  it('import: a join with names, units, decimals, no-value texts and a date', () => {
    const raw = {
      fieldConfig: {
        defaults: {},
        overrides: [
          by('CPU', { unit: 'percentunit' }),
          by('Value #B', { displayName: 'Memory', unit: 'bytes', decimals: 1 }),
          by('Value #C', {
            unit: 'dateTimeAsIso',
            mappings: [{ type: 'special', options: { match: 'null', result: { text: 'never' } } }],
          }),
        ],
      },
      transformations: [
        join('pod'),
        t('organize', { renameByName: { 'Value #A': 'CPU', pod: 'Pod' } }),
      ],
    };
    const r = run(raw, three);
    expect(r.codes).toEqual([]);
    expect(r.unit).toBeUndefined();
    expect(r.overrides).toEqual([
      { match: name('pod'), set: { displayName: 'Pod' } },
      { match: name('Value #A'), set: { displayName: 'CPU', unit: { id: 'percentUnit' } } },
      {
        match: name('Value #B'),
        set: { displayName: 'Memory', unit: { id: 'bytes' }, decimals: 1 },
      },
      { match: name('Value #C'), set: { unit: { id: 'dateTime' }, noValue: 'never' } },
    ]);
    // Another part has other letters, and only the settings of its own columns.
    expect(run(raw, three, { C: 'A' }).overrides).toEqual([
      { match: name('pod'), set: { displayName: 'Pod' } },
      { match: name('Value'), set: { unit: { id: 'dateTime' }, noValue: 'never' } },
    ]);
  });

  it('a range query’s column goes by its reducer, a calculation by the name the file gives it', () => {
    const raw = {
      fieldConfig: { defaults: {}, overrides: [by('Value #A', { displayName: 'Load' })] },
      transformations: [join('pod')],
    };
    const range = three.slice(0, 2).map((x) => ({ ...x, instant: false }));
    expect(run(raw, range).overrides).toEqual([
      { match: name('Last #A'), set: { displayName: 'Load' } },
    ]);
    const old = {
      transform: 'timeseries_aggregations',
      columns: [
        { text: 'Avg', value: 'avg' },
        { text: 'Max', value: 'max' },
      ],
      styles: [{ pattern: 'Metric', alias: 'Host', type: 'string' }],
    };
    expect(run(old, [q('A', null, false)]).overrides).toEqual([
      { match: name('Series'), set: { displayName: 'Host' } },
      { match: name('Mean'), set: { displayName: 'Avg' } },
    ]);
  });

  it('dates: other forms are said, an age stays a number', () => {
    const date = (u: string) =>
      run({ fieldConfig: { defaults: { unit: u }, overrides: [] } }, [q('A', ['pod'])]);
    for (const u of ['dateTimeAsIso', 'dateTimeAsSystem'])
      expect(date(u)).toMatchObject({
        unit: undefined,
        overrides: [{ match: name('Value'), set: { unit: { id: 'dateTime' } } }],
        codes: [],
      });
    for (const u of ['dateTimeAsUS', 'time:DD.MM.YY'])
      expect(date(u)).toMatchObject({
        overrides: [{ match: name('Value'), set: { unit: { id: 'dateTime' } } }],
        codes: ['columnOption'],
      });
    expect(date('dateTimeFromNow')).toMatchObject({ unit: { id: 'none' }, codes: ['unitTime'] });
    expect(date('dateTimeFromNow').overrides).toBeUndefined();
  });

  it('over time: the queries’ columns together, the time by its name; a value’s name is said', () => {
    const raw = {
      fieldConfig: {
        defaults: {},
        overrides: [
          by('Time', { displayName: 'When' }),
          by('Value', { unit: 'dateTimeAsIso', decimals: 0, displayName: 'Seen' }),
        ],
      },
    };
    const r = run(raw, [q('A', ['pod'], false)]);
    expect(r.overrides).toEqual([
      { match: name('Time'), set: { displayName: 'When' } },
      { match: { by: 'type', type: 'number' }, set: { unit: { id: 'dateTime' }, decimals: 0 } },
    ]);
    expect(r.codes).toEqual(['columnNames', 'timeRows']);
  });

  it('rows one after another share a column: its names and units stay said', () => {
    const raw = {
      fieldConfig: {
        defaults: {},
        overrides: [
          by('Value #A', { unit: 's', displayName: 'Age' }),
          by('Value #B', { unit: 'bytes' }),
        ],
      },
    };
    const r = run(raw, [q('A', ['a']), q('B', ['b'])]);
    expect(r.overrides).toBeUndefined();
    expect(r.unit).toEqual({ id: 'none' });
    expect(r.codes).toEqual(['rowsAfter', 'columnUnits', 'columnNames']);
  });

  it('a joined label by the name the source numbers it with', () => {
    const raw = {
      transformations: [
        join('workload'),
        t('organize', { renameByName: { 'kind 1': 'Type' }, excludeByName: { 'kind 2': true } }),
      ],
    };
    const r = run(raw, [q('A', ['workload', 'kind']), q('B', ['workload', 'kind'])]);
    expect(r.overrides).toEqual([{ match: name('kind'), set: { displayName: 'Type' } }]);
    expect(r.codes).toEqual(['joinKey']);
  });

  it('a join of calculations: a column for each query', () => {
    const raw = {
      fieldConfig: { defaults: {}, overrides: [by('Max', { displayName: 'Peak', unit: 's' })] },
      transformations: [join('pod'), t('reduce', { reducers: ['max'], labelsToFields: true })],
    };
    const range = three.slice(0, 2).map((x) => ({ ...x, instant: false }));
    const r = run(raw, range);
    expect(r.unit).toEqual({ id: 'seconds' });
    expect(r.overrides).toEqual([
      { match: name('Max #A'), set: { displayName: 'Peak' } },
      { match: name('Max #B'), set: { displayName: 'Peak' } },
    ]);
  });

  it('rows one after another keep what all queries agree on', () => {
    const date = { unit: 'dateTimeAsIso' };
    const raw = {
      fieldConfig: {
        defaults: {},
        overrides: [by('Value #A', { ...date, decimals: 1 }), by('Value #B', date)],
      },
    };
    const r = run(raw, [q('A', ['a']), q('B', ['b'])]);
    expect(r.overrides).toEqual([{ match: name('Value'), set: { unit: { id: 'dateTime' } } }]);
    expect(r.codes).toEqual(['rowsAfter', 'columnOption']);
  });

  it('old styles: a date, a text without maps, and a name made of a pattern’s groups', () => {
    const old = (...styles: object[]) => run({ transform: 'table', styles }, [q('A', ['pod'])]);
    const date = old({ pattern: 'Value', type: 'date', alias: 'Seen' });
    expect(date.overrides).toEqual([
      { match: name('Value'), set: { displayName: 'Seen', unit: { id: 'dateTime' } } },
    ]);
    expect(date.codes).toEqual([]);
    const other = old({ pattern: 'Value', type: 'date', dateFormat: 'MM/DD/YY' });
    expect(other.overrides).toEqual([{ match: name('Value'), set: { unit: { id: 'dateTime' } } }]);
    expect(other.codes).toEqual(['columnOption']);
    // A style of nothing says nothing, and one that finds no column isn't a lost value.
    expect(old({ pattern: 'gone', type: 'string' }).codes).toEqual([]);
    expect(old({ pattern: 'gone', type: 'date' }).codes).toEqual(['columnOption']);
    const groups = old({ pattern: '/(Val)ue/', type: 'number', alias: '$1' });
    expect(groups.overrides).toBeUndefined();
    expect(groups.codes).toEqual(['columnNames']);
  });

  it('the later of two texts for null wins', () => {
    const none = (text: string) => ({
      mappings: [{ type: 'special', options: { match: 'null', result: { text } } }],
    });
    const raw = {
      fieldConfig: {
        defaults: {},
        overrides: [by('/.*/', none('-'), 'byRegexp'), by('Value', none('never'))],
      },
    };
    expect(run(raw, [q('A', ['pod'])]).overrides).toContainEqual({
      match: name('Value'),
      set: { noValue: 'never' },
    });
  });

  it('a name with a variable is written as it is, and said', () => {
    const raw = {
      transformations: [t('organize', { renameByName: { Value: 'Load of $host' } })],
    };
    const r = run(raw, [q('A', ['pod'])]);
    expect(r.overrides).toEqual([{ match: name('Value'), set: { displayName: 'Load of $host' } }]);
    expect(r.codes).toEqual(['columnOption']);
  });
});
