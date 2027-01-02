/** `unit:audit-check-text` (#992, ENT-017): the parts of a check as one, and every outcome in the words of the command. */
import { describe, expect, it } from 'vitest';
import type { AuditCheck } from '../../../api/audit';
import { foundOf, joined, namesOf } from './checkText';

const id = (iso: string): string => String(Date.parse(iso) * 1000);
const AT = '2026-11-02T10:00:00Z';
const BEFORE = '2026-11-01T09:00:00Z';
const SOUND: AuditCheck = {
  checked: 1234,
  from: '2026-10-01T00:00:00Z',
  to: BEFORE,
  start: 'first',
  hash: 'ab'.repeat(32),
};
const said = (c: AuditCheck, o: { isWhole?: boolean; expect?: boolean } = {}) =>
  foundOf(c, 'UTC', { isWhole: true, expect: false, ...o }).map(
    ({ text, tone }) => `${tone ?? '-'} ${text}`,
  );
const SPAN = 'from 1 Oct 2026, 00:00:00 UTC to 1 Nov 2026, 09:00:00 UTC, 1,234 entries';

describe('unit:audit-check-text: parts', () => {
  const some = (count: number, n: number) => ({ count, ids: Array.from({ length: n }, () => '1') });

  it('has the beginning of the first and the end of the last, and adds up', () => {
    const all = joined(
      { ...SOUND, next: '7', unclear: some(15, 15), expected: '5' },
      { checked: 2, from: AT, to: AT, hash: 'c', unclear: some(30, 20), late: some(1, 1) },
    );
    expect(all).toEqual({
      ...SOUND,
      checked: 1236,
      to: AT,
      hash: 'c',
      unclear: some(45, 20),
      late: some(1, 1),
      expected: '5',
    });
  });

  it('keeps the end of the part before when nothing more was there, and its fault', () => {
    const broken = { why: 'end', id: '9', at: AT } as const;
    expect(joined({ ...SOUND, next: '7' }, { checked: 0, broken })).toEqual({ ...SOUND, broken });
  });

  it('counts anew when what was checked is too old by now', () => {
    const anew: AuditCheck = { checked: 3, start: 'continues', from: AT, to: AT, hash: 'd' };
    expect(joined({ ...SOUND, next: '7', unclear: some(1, 1), expected: '5' }, anew)).toEqual(anew);
    expect(joined(null, anew)).toBe(anew);
  });
});

describe('unit:audit-check-text: outcomes', () => {
  it('unbroken, from the first entry or from older ones on', () => {
    expect(said(SOUND)).toEqual([`ok Unbroken ${SPAN}. It begins with the very first entry.`]);
    expect(said({ ...SOUND, start: 'continues', checked: 1 })[0]).toMatch(
      /09:00:00 UTC, 1 entry\. It goes on from older ones that aren’t kept any more\.$/,
    );
  });

  it('nothing that is new enough, and a log without a sign of any', () => {
    expect(said({ checked: 0, hash: 'a' })[0]).toMatch(/^ok Unbroken: no entry is as new/);
    expect(said({ checked: 0 })[0]).toMatch(
      /^watch The log is empty: .*somebody has emptied it\.$/,
    );
  });

  it('entries to look at are no fault, and nor is it simply unbroken', () => {
    expect(said({ ...SOUND, unclear: { count: 1, ids: ['1'] } })).toEqual([
      `watch Unbroken ${SPAN}, but for what follows. It begins with the very first entry.`,
    ]);
    expect(said({ ...SOUND, late: { count: 1, ids: ['1'] } })[0]).toMatch(/^watch /);
  });

  const at = { id: id(AT), at: AT };
  it.each<[string, AuditCheck['broken'], RegExp]>([
    [
      'changed',
      { why: 'changed', ...at },
      /entry of 2 Nov 2026, 10:00:00 UTC isn’t as it was written/,
    ],
    [
      'gap',
      { why: 'gap', ...at, after: id(BEFORE) },
      /1 Nov 2026, 09:00:00 UTC and 2 Nov 2026, 10:/,
    ],
    [
      'gap at the oldest',
      { why: 'gap', ...at },
      /what came before the entry of 2 Nov.*, the oldest/,
    ],
    ['end', { why: 'end', ...at }, /After the entry of 2 Nov 2026, 10:00:00 UTC some are missing/],
    ['all gone', { why: 'end' }, /entries were written, and none of them is there/],
  ])('broken: %s', (_, broken, says) => {
    const [first, before, readOn] = said({ ...SOUND, ...(broken ? { broken } : {}) });
    expect(first).toMatch(/^failing Broken: /);
    expect(first).toMatch(says);
    expect(first).not.toMatch(/[Ss]omebody/);
    expect(before).toBe(`- Before that it is unbroken ${SPAN}. What comes after wasn’t looked at.`);
    expect(readOn).toContain('docs/operations/audit-log.md');
    expect(said({ checked: 0, ...(broken ? { broken } : {}) })).toHaveLength(2);
  });

  it('tells two entries of one second apart, and says the zone of each time', () => {
    const [a, b, c] = ['1793613600123456', '1793613600123457', '1793613601000000'];
    expect([...namesOf([a, b, c], 'UTC').values()]).toEqual([
      '2 Nov 2026, 10:00:00.123456 UTC',
      '2 Nov 2026, 10:00:00.123457 UTC',
      '2 Nov 2026, 10:00:01 UTC',
    ]);
    const gap = { why: 'gap', id: b, at: AT, after: a } as const;
    expect(said({ checked: 0, broken: gap })[0]).toContain(
      'entries of 2 Nov 2026, 10:00:00.123456 UTC and 2 Nov 2026, 10:00:00.123457 UTC something',
    );
    // The hour that comes twice.
    const twice = ['1792886400000000', '1792890000000000'];
    expect([...namesOf(twice, 'Europe/London').values()]).toEqual([
      '25 Oct 2026, 01:00:00 BST',
      '25 Oct 2026, 01:00:00 GMT',
    ]);
  });

  it('a check that isn’t whole says how far it came, and never that the log is unbroken', () => {
    expect(said(SOUND, { isWhole: false })).toEqual([
      `- So far it is unbroken ${SPAN}. The rest wasn’t looked at.`,
    ]);
    expect(said({ checked: 0 }, { isWhole: false })).toEqual(['- Nothing was checked.']);
  });

  it('a hash that was noted: found, found with entries to look at, the last one, and not found', () => {
    const last = (c: AuditCheck, o = {}) => said(c, { expect: true, ...o }).at(-1);
    const found = { ...SOUND, expected: id(AT) };
    const broken = { why: 'changed', ...at } as const;
    expect(last(found)).toBe(
      'ok The hash that you gave is that of the entry of 2 Nov 2026, 10:00:00 UTC: all up to it is as it was then.',
    );
    expect(last({ ...found, late: { count: 1, ids: ['1'] } })).toMatch(/no other hash up to it/);
    expect(last({ checked: 0, hash: 'a', expected: id(AT) })).toMatch(
      /still that of the last entry/,
    );
    expect(last(SOUND)).toMatch(/^failing No entry has the hash that you gave/);
    expect(last({ ...SOUND, broken })).toMatch(/^- Up to there no entry has/);
    expect(last(SOUND, { isWhole: false })).toMatch(/^- Up to there no entry has/);
    expect(last({ ...found, broken })).toMatch(/^- The hash that you gave is that of/);
  });
});
