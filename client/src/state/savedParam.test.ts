// unit:saved-param (SRF-083, T09-022)
import { describe, expect, it } from 'vitest';
import { EXPLORE_KEYS, readExploreParams, writeExploreParams } from './exploreParams';
import { LOGS_KEYS, readLogsParams, writeLogsParams } from './logsParams';
import { PROM_KEYS, readPromAsks, writePromAsks } from './promParams';
import { readSaved, SAVED_PARAM, withSaved } from './savedParam';

describe('saved (unit:saved-param)', () => {
  it('reads a uid with the state that was opened', () => {
    for (const [value, want] of [
      ['a-1.1767190000000', { uid: 'a-1', etag: '1767190000000' }],
      ['0', { uid: '0', etag: null }],
      ['a'.repeat(40) + '.1', { uid: 'a'.repeat(40), etag: '1' }],
      ['a.9223372036854775807', { uid: 'a', etag: '9223372036854775807' }],
      // Above what an ETag of the server can be: no state is known.
      ['a.9223372036854775808', { uid: 'a', etag: null }],
      ['a.9999999999999999999', { uid: 'a', etag: null }],
    ] as const)
      expect(readSaved([['saved', value]]), value).toEqual(want);
  });

  it('takes nothing else for one', () => {
    for (const value of [
      '',
      '.1',
      'a.',
      'a.0',
      'a.01',
      'a.x',
      'a.1.2',
      'a.-1',
      'a.1\n',
      'A.1',
      'a b',
      'a'.repeat(41),
      'a.' + '9'.repeat(20),
    ])
      expect(readSaved([['saved', value]]), JSON.stringify(value)).toBeNull();
    expect(readSaved([['q', 'a.1']])).toBeNull();
  });

  it('counts the first of several', () => {
    const two = [
      ['saved', 'a.1'],
      ['saved', 'b.2'],
    ] as const;
    expect(readSaved(two)).toEqual({ uid: 'a', etag: '1' });
    expect(withSaved(two, null)).toEqual([]);
  });

  it('is written in its place, and reads back', () => {
    const rest = [
      ['q', 'up'],
      ['saved', 'old.1'],
      ['vis', 'bars'],
    ] as const;
    expect(withSaved(rest, { uid: 'new', etag: '7' })).toEqual([
      ['q', 'up'],
      ['saved', 'new.7'],
      ['vis', 'bars'],
    ]);
    expect(withSaved([['tz', 'UTC']], { uid: 'new', etag: null })).toEqual([
      ['saved', 'new'],
      ['tz', 'UTC'],
    ]);
    for (const s of [
      { uid: 'a', etag: null },
      { uid: 'b', etag: '12' },
    ])
      expect(readSaved(withSaved(rest, s))).toEqual(s);
    expect(withSaved(rest, null)).toEqual([
      ['q', 'up'],
      ['vis', 'bars'],
    ]);
  });

  it('is no key of a page, whose writers leave it alone', () => {
    expect([...PROM_KEYS, ...EXPLORE_KEYS, ...LOGS_KEYS]).not.toContain(SAVED_PARAM);
    const rest = withSaved([['q', 'up']], { uid: 'a', etag: '1' });
    for (const written of [
      writePromAsks(rest, readPromAsks(rest)),
      writeExploreParams(rest, readExploreParams(rest)),
      writeLogsParams(rest, readLogsParams(rest)),
    ])
      expect(readSaved(written)).toEqual({ uid: 'a', etag: '1' });
  });
});
