import { describe, expect, it } from 'vitest';
import { instant, range, COMPLETE, T } from '../../dev/categorySynth';
import { instances, joinRefs, pair } from '../../dev/tableSynth';
import { xxh3Hex } from '../../data/xxh3';
import type { Thresholds } from '../thresholds';
import {
  cellNumber,
  cellText,
  DEFAULT_TABLE_OPTIONS,
  STATE_NONE,
  stateCode,
  tableModel,
  type RefResult,
  type TableModel,
  type TableOptions,
} from './model';

const CTX = { unit: { kind: 'none' } as const, thresholds: null, legendFormat: null };
const one = (result: RefResult['result']): RefResult[] => [
  { ref: 'A', legendFormat: null, result },
];
const opts = (o: Partial<TableOptions> = {}): TableOptions => ({ ...DEFAULT_TABLE_OPTIONS, ...o });
const headers = (m: TableModel) => m.fields.map((f) => f.header);
const column = (m: TableModel, id: string) =>
  Array.from({ length: m.n }, (_, r) => cellText(m, id, r));

describe('unit:table-model', () => {
  it('an instant vector: one row per series, label columns, then Value', () => {
    const m = tableModel(one(instances()), null, opts(), CTX);
    expect(m.n).toBe(3);
    expect(headers(m)).toEqual(['instance', 'job', 'Value']);
    expect(m.fields.map((f) => f.type)).toEqual(['string', 'string', 'number']);
    expect(column(m, 'instance')).toEqual(['i-1', 'i-2', 'i-3']);
    expect(column(m, 'job')).toEqual(['api', 'api', 'web']);
    expect([0, 1, 2].map((r) => cellNumber(m, 'Value', r))).toEqual([4, 9, 2]);
    expect(m.num.get('Value')).toBeInstanceOf(Float64Array);
    expect(m.str.get('job')).toBeInstanceOf(Uint32Array);
    expect(m.fields.find((f) => f.id === 'Value')?.unit).toEqual({ kind: 'none' });
    expect(m.fields.find((f) => f.id === 'job')?.unit).toBeNull();
  });

  it('labels: __name__ first, then by how many rows have them, then by key', () => {
    const r = instant([
      { labels: { zone: 'a', b: '1' }, value: 1 },
      { labels: { zone: 'b', __name__: 'up' }, value: 2 },
      { labels: { zone: 'c', a: 'x' }, value: 3 },
    ]);
    expect(headers(tableModel(one(r), null, opts(), CTX))).toEqual([
      '__name__',
      'zone',
      'a',
      'b',
      'Value',
    ]);
  });

  it('a range result with reducers [last, max]: Last and Max', () => {
    const m = tableModel(one(pair()), null, opts({ reducers: ['last', 'max'] }), CTX);
    expect(m.n).toBe(2);
    expect(headers(m)).toEqual(['__name__', 'instance', 'Last', 'Max']);
    expect(m.fields.find((f) => f.id === 'Max')?.reducer).toBe('max');
    expect([cellNumber(m, 'Last', 0), cellNumber(m, 'Max', 0)]).toEqual([5, 5]);
    expect([cellNumber(m, 'Last', 1), cellNumber(m, 'Max', 1)]).toEqual([6, 7]);
    expect(m.spark?.get(m.keys[0] ?? '')?.values.length).toBe(4);
  });

  it("rows: 'time' with 2 series over 4 steps: 4 rows, Time and one column per series", () => {
    const m = tableModel(one(pair()), null, opts({ rows: 'time' }), CTX);
    expect(m.n).toBe(4);
    expect(m.fields[0]?.type).toBe('time');
    expect(headers(m)).toEqual(['Time', 'up{instance="i-1"}', 'up{instance="i-2"}']);
    expect(Array.from({ length: 4 }, (_, r) => cellNumber(m, 'Time', r))).toEqual([...T]);
    expect(Number.isNaN(cellNumber(m, m.fields[2]?.id ?? '', 1))).toBe(true);
    expect(m.keys).toEqual(T.map((t) => `t:${String(t)}`));
    expect(m.members.every((x) => x === null)).toBe(true);
  });

  it('a LogQL count (T27-002): time rows read 0 where no sample; reducers and sparkline', () => {
    const r = pair();
    if (r.kind !== 'series') throw new Error('series');
    const count = { ...r, countLike: true as const };
    const m = tableModel(one(count), null, opts({ rows: 'time' }), CTX);
    expect(cellNumber(m, m.fields[2]?.id ?? '', 1)).toBe(0);
    const plain = tableModel(one(r), null, opts({ reducers: ['mean', 'min'] }), CTX);
    const c = tableModel(one(count), null, opts({ reducers: ['mean', 'min'] }), CTX);
    expect([cellNumber(c, 'Mean', 1), cellNumber(c, 'Min', 1)]).toEqual([
      cellNumber(plain, 'Mean', 1),
      cellNumber(plain, 'Min', 1),
    ]);
    const sparks = [...(c.spark?.values() ?? [])].flatMap((x) => Array.from(x.values));
    expect(sparks.length).toBe(8);
    expect(sparks.every(Number.isFinite)).toBe(true);
  });

  it("an instant vector with rows: 'time' is as series; a scalar is one row", () => {
    expect(tableModel(one(instances()), null, opts({ rows: 'time' }), CTX).n).toBe(3);
    const scalar = {
      kind: 'scalar',
      scalar: { value: 42, timestampMs: 5000 },
      completeness: COMPLETE,
    } as const;
    const s = tableModel(one(scalar), null, opts(), CTX);
    expect(headers(s)).toEqual(['Value']);
    expect(cellNumber(s, 'Value', 0)).toBe(42);
    const st = tableModel(one(scalar), null, opts({ rows: 'time' }), CTX);
    expect(headers(st)).toEqual(['Time', 'Value']);
    expect(st.keys).toEqual(['t:5000']);
  });

  it('refs A and B joined by instance: 3 rows, B empty for i-3', () => {
    const m = tableModel(joinRefs(), null, opts({ joinBy: ['instance'] }), CTX);
    expect(m.n).toBe(3);
    expect(headers(m)).toEqual(['instance', 'Value #A', 'Value #B']);
    expect(m.fields.map((f) => f.ref)).toEqual([null, 'A', 'B']);
    expect(column(m, 'instance')).toEqual(['i-1', 'i-2', 'i-3']);
    expect(cellNumber(m, 'Value #B', 0)).toBe(0.5);
    expect(Number.isNaN(cellNumber(m, 'Value #B', 2))).toBe(true);
    expect(cellText(m, 'Value #B', 2)).toBe('');
    const canon = new Uint8Array([
      ...new TextEncoder().encode('instance'),
      0xff,
      ...new TextEncoder().encode('i-1'),
      0xff,
    ]);
    expect(m.keys[0]).toBe(`j:${xxh3Hex(canon)}`);
    expect(m.members[0]?.length).toBe(2);
    expect(m.members[2]?.length).toBe(1);
    expect(m.coverage.conflicts).toBe(0);
  });

  it('a range query without series keeps its column’s id, and so what is set on it', () => {
    const [a] = joinRefs();
    const ranged = pair();
    if (a === undefined || ranged.kind !== 'series') throw new Error('refs');
    const ref = (r: 'A' | 'B', result: RefResult['result']): RefResult => ({
      ref: r,
      legendFormat: null,
      result,
    });
    const none = { ...ranged, series: [] };
    const by = opts({ joinBy: ['instance'] });
    const ids = (rs: RefResult[], o = by) => tableModel(rs, null, o, CTX).fields.map((f) => f.id);
    expect(ids([ref('A', ranged), ref('B', none)])).toEqual(['instance', 'Last #A', 'Last #B']);
    expect(ids([ref('A', ranged), ref('B', ranged)])).toEqual(['instance', 'Last #A', 'Last #B']);
    // An instant one is an instant one without series too.
    const now = instances();
    if (now.kind !== 'series') throw new Error('series');
    expect(ids([a, ref('B', { ...now, series: [] })])).toEqual([
      'instance',
      'Value #A',
      'Value #B',
    ]);
    expect(ids([ref('A', none)], opts())).toEqual(['Last']);
  });

  it('without joinBy: 5 rows after a Query column, B keys distinct from A', () => {
    const m = tableModel(joinRefs(), null, opts(), CTX);
    expect(m.n).toBe(5);
    expect(headers(m)[0]).toBe('Query');
    expect(headers(m)).toEqual(['Query', 'instance', 'job', 'mode', 'Value']);
    expect(column(m, 'Query')).toEqual(['A', 'A', 'A', 'B', 'B']);
    expect(new Set(m.keys).size).toBe(5);
    expect(cellText(m, 'mode', 0)).toBe('');
  });

  it('a join conflict keeps the larger value and is counted; a missing joinBy label is empty', () => {
    const refs = joinRefs();
    const b: RefResult = {
      ref: 'B',
      legendFormat: null,
      result: instant([
        { labels: { instance: 'i-1', mode: 'user' }, value: 0.5 },
        { labels: { instance: 'i-1', mode: 'system' }, value: 0.75 },
        { labels: { mode: 'idle' }, value: 0.1 },
      ]),
    };
    const m = tableModel([refs[0] as RefResult, b], null, opts({ joinBy: ['instance'] }), CTX);
    expect(m.coverage.conflicts).toBe(1);
    expect(cellNumber(m, 'Value #B', 0)).toBe(0.75);
    expect(m.n).toBe(4);
    expect(cellText(m, 'instance', 3)).toBe('');
    expect(cellNumber(m, 'Value #B', 3)).toBe(0.1);
  });

  it('duplicate series of one key are merged first (T22-003)', () => {
    const r = instant([
      { key: '00000000000000aa', labels: { job: 'a' }, value: 1 },
      { key: '00000000000000aa', labels: { job: 'a' }, value: 3 },
    ]);
    const m = tableModel(one(r), null, opts(), CTX);
    expect(m.n).toBe(1);
    expect(m.coverage.duplicates).toBe(1);
    expect(m.coverage.conflicts).toBe(1);
    expect(cellNumber(m, 'Value', 0)).toBe(3);
  });

  it("labels: 'name' gives one Series column named by T22-018", () => {
    const m = tableModel(one(instances()), null, opts({ labels: 'name' }), {
      ...CTX,
      legendFormat: '{{job}}/{{instance}}',
    });
    expect(headers(m)).toEqual(['Series', 'Value']);
    expect(column(m, 'Series')).toEqual(['api/i-1', 'api/i-2', 'web/i-3']);
  });

  it('keys: a series row keeps its series key', () => {
    const m = tableModel(one(instances()), null, opts(), CTX);
    const r = instances();
    expect(m.keys).toEqual(r.kind === 'series' ? r.series.map((s) => s.key) : []);
    expect(m.members.every((x) => x === null)).toBe(true);
  });

  it('value columns take the threshold state; label columns none', () => {
    const th: Thresholds = {
      direction: 'above',
      steps: [
        { value: 5, state: 'watch', label: '' },
        { value: 8, state: 'failing', label: '' },
      ],
    };
    const m = tableModel(one(instances()), null, opts(), { ...CTX, thresholds: th });
    expect(Array.from(m.states.get('Value') ?? [])).toEqual([
      stateCode('ok'),
      stateCode('failing'),
      stateCode('ok'),
    ]);
    expect(m.states.has('job')).toBe(false);
    expect(m.coverage.worstState).toBe('failing');
    const none = tableModel(one(instances()), null, opts(), CTX);
    expect(none.states.size).toBe(0);
    expect(STATE_NONE).toBe(255);
  });

  it('a baseline run’s completeness is the coverage baseline; the query’s is merged', () => {
    const q = { ...COMPLETE, truncated: true };
    const m = tableModel(
      [{ ref: 'A', legendFormat: null, result: range([{ labels: { a: '1' }, values: [1] }], q) }],
      instances(),
      opts(),
      CTX,
    );
    expect(m.coverage.query.truncated).toBe(true);
    expect(m.coverage.baseline).toEqual(COMPLETE);
    expect(m.coverage.total).toBe(1);
  });

  it('no results: an empty model', () => {
    const m = tableModel([], null, opts(), CTX);
    expect(m.n).toBe(0);
    expect(m.fields).toEqual([]);
  });
});
