/** `unit:trace-address` (T09-023): the keys of the page of one trace, there and back. */
import { describe, expect, it } from 'vitest';
import type { TraceAttribute } from '../api/traces';
import { readAttribute, readOne, writeOne, type OneAsks } from './oneTraceParams';

const NOTHING: OneAsks = { split: null, step: null, view: null, at: null };

describe('unit:trace-address', () => {
  it.each<TraceAttribute>([
    { intrinsic: 'name' },
    { intrinsic: 'status' },
    { scope: 'resource', key: 'hall' },
    { scope: 'span', key: 'a b.c' },
    { scope: 'resource', key: 'with "quotes" and \\' },
  ])('an attribute comes back: %o', (split) => {
    const pairs = writeOne([], { ...NOTHING, split });
    expect(readOne(pairs)).toEqual({ ...NOTHING, split });
  });

  it('all keys come back, sorted, and others stay', () => {
    const all = { split: null, step: '4ad91ee0fec74f83', view: { from: 0, to: 900 }, at: 17 };
    const pairs = writeOne(
      [
        ['tz', 'UTC'],
        ['step', 'old'],
      ],
      all,
    );
    expect(pairs).toEqual([
      ['at', '17'],
      ['step', '4ad91ee0fec74f83'],
      ['tz', 'UTC'],
      ['view', '0-900'],
    ]);
    expect(readOne(pairs)).toEqual(all);
    expect(writeOne(pairs, NOTHING)).toEqual([['tz', 'UTC']]);
  });

  it.each([
    ['view', '5-5'],
    ['view', '9-1'],
    ['view', '1-2-3'],
    ['view', '-1-2'],
    ['view', '3d'],
    ['step', 'xyz'],
    ['at', '1.5'],
    ['at', '99999999999999999999'],
    ['split', 'hall'],
    ['split', 'resource.'],
    ['split', 'resource."'],
    ['split', 'resource."\\x"'],
  ])('%s=%s says nothing', (key, value) => {
    expect(readOne([[key, value]])).toEqual(NOTHING);
  });

  it('only a text is an attribute’s name', () => {
    expect(readAttribute('resource.""')).toBeNull();
  });
});
