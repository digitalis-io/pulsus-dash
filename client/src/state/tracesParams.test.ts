import { describe, expect, it } from 'vitest';
import type { SearchParamPair } from './contextSearch';
import {
  readFind,
  readMap,
  readOne,
  readTwo,
  writeFind,
  writeMap,
  writeOne,
  writeTwo,
} from './tracesParams';

const OTHERS: SearchParamPair[] = [
  ['zz', '1'],
  ['saved', 'a.1'],
];
const pairs = (o: Readonly<Record<string, string>>): SearchParamPair[] => Object.entries(o);

const ID = '0123456789abcdef';

// unit:traces-params (IA-022, T09-023): the keys of each page of traces.
describe('unit:traces-params', () => {
  it('each page comes back from its address, other keys stay, sorted by key', () => {
    const find = {
      q: '{ span."a b" = "1" }',
      by: { scope: 'span', key: 'a b' } as const,
      sel: { from: 1, to: 2, min: 0, max: 5 },
      show: 'rate',
      stands: true,
    };
    const f = writeFind(OTHERS, find);
    expect(f).toEqual([
      ['by', 'span."a b"'],
      ['q', '{ span."a b" = "1" }'],
      ['saved', 'a.1'],
      ['sel', '1,2,0,5'],
      ['show', 'rate'],
      ['view', '3d'],
      ['zz', '1'],
    ]);
    expect(readFind(f)).toEqual(find);
    const one = {
      split: { intrinsic: 'name' } as const,
      step: ID,
      view: { from: 0, to: 2500 },
      at: 1_767_268_800_000,
    };
    expect(writeOne([], one)).toEqual(
      pairs({ at: '1767268800000', split: 'name', step: ID, view: '0-2500' }),
    );
    expect(readOne(writeOne(OTHERS, one))).toEqual(one);
    const rows = { ...one, split: 'rows' } as const;
    expect(writeOne([], rows)).toContainEqual(['split', 'rows']);
    expect(readOne(writeOne(OTHERS, rows))).toEqual(rows);
    const two = { a: ID + ID, b: ID, split: null };
    expect(readTwo(writeTwo(OTHERS, two))).toEqual(two);
    const map = {
      q: '{ }',
      by: { scope: 'resource', key: 'region' } as const,
      focus: { value: { type: 'string', value: '1' } as const },
      into: { value: { type: 'int', value: '2' } as const },
      near: true,
      outside: { scope: 'span', key: 'peer' } as const,
      stands: null,
    };
    expect(writeMap([], map)).toEqual(
      pairs({
        by: 'resource.region',
        focus: '"1"',
        into: '2',
        near: '1',
        outside: 'span.peer',
        q: '{ }',
      }),
    );
    // Nothing is beside a box that isn't chosen.
    expect(writeMap([], { ...map, focus: null }).map(([k]) => k)).toEqual(['by', 'outside', 'q']);
    expect(readMap(pairs({ into: '2', near: '1' }))).toMatchObject({ into: null, near: false });
    expect(readMap(writeMap(OTHERS, map))).toEqual(map);
    // A flat map is one for whoever opens its address, however they left theirs.
    expect(writeMap([], { ...map, stands: false })).toContainEqual(['view', '2d']);
    for (const stands of [true, false])
      expect(readMap(writeMap(OTHERS, { ...map, stands })).stands).toBe(stands);
    expect(readMap(writeMap([], { ...map, focus: { value: null } })).focus).toEqual({
      value: null,
    });
  });

  it('what is as usual isn’t written', () => {
    const none = { q: ' ', by: null, sel: null, show: '', stands: false };
    expect(writeFind(writeFind(OTHERS, { ...none, q: 'x', stands: true }), none)).toEqual(
      [...OTHERS].reverse(),
    );
    expect(readFind([])).toEqual({ ...none, q: '' });
    expect(writeTwo([], { a: null, b: null, split: null })).toEqual([]);
  });

  it('a part of a unit is rounded outwards, so that it can be read', () => {
    const one = { split: null, step: null, view: { from: 0.5, to: 3.25 }, at: 7.6 };
    expect(readOne(writeOne([], one))).toEqual({ ...one, view: { from: 0, to: 4 }, at: 8 });
    const sel = { from: 1.5, to: 2.5, min: 0.5, max: 5.1 };
    const find = { q: '', by: null, sel, show: '', stands: false };
    expect(readFind(writeFind([], find)).sel).toEqual({ from: 1, to: 3, min: 0, max: 6 });
  });

  it('the first of two counts', () => {
    expect(
      readFind([
        ['q', 'a'],
        ['q', 'b'],
      ]).q,
    ).toBe('a');
  });

  it.each([
    ['by', 'region'],
    ['by', 'duration'],
    ['by', '.region'],
    ['sel', '1,2,3'],
    ['sel', '2,1,0,5'],
    ['sel', '1,2,5,5'],
    ['sel', '1,2,-1,5'],
    ['sel', '1,2,0,99999999999999999'],
    ['view', '2d'],
  ])('find: %s=%s says nothing', (key, value) => {
    expect(readFind([[key, value]])).toEqual(readFind([]));
  });

  it.each([
    ['step', 'abc'],
    ['step', ID + ID],
    ['view', '5-5'],
    ['view', '1.5-3'],
    ['view', '3d'],
    ['at', 'now'],
    ['at', '01'],
    ['split', 'span.a = 1'],
  ])('one: %s=%s says nothing', (key, value) => {
    expect(readOne([[key, value]])).toEqual({ split: null, step: null, view: null, at: null });
  });

  it('two and map: ids in small letters, a focus that is no value says nothing', () => {
    expect(readTwo(pairs({ a: ID.toUpperCase(), b: 'x' }))).toEqual({
      a: ID,
      b: null,
      split: null,
    });
    expect(readMap(pairs({ focus: 'north' })).focus).toBeNull();
  });
});
