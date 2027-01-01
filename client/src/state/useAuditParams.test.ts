/** `unit:audit-params` (#992): the filters of the audit log in the address, and back. */
import { describe, expect, it } from 'vitest';
import { NO_AUDIT_FILTER, readAuditParams, writeAuditParams } from './useAuditParams';

const NONE = { ...NO_AUDIT_FILTER, entry: '' };

describe('unit:audit-params', () => {
  it('writes only what is set, beside what others have there, and reads the same', () => {
    const p = {
      actor: '0197c1f0-5d1e-7a53-8f0b-2f6d3f1f9a01',
      token: 't-1',
      change: 'delete',
      kind: 'alert_rule',
      resource: 'contact_point:a:b c',
      subject: 's-1',
      entry: '1798362000123456',
    } as const;
    const out = writeAuditParams(
      [
        ['view', 'x'],
        ['kind', 'board'],
      ],
      p,
    );
    expect(out.map(([k]) => k)).toEqual([...out.map(([k]) => k)].sort());
    expect(out).toContainEqual(['view', 'x']);
    expect(out.filter(([k]) => k === 'kind')).toEqual([['kind', 'alert_rule']]);
    expect(readAuditParams(out)).toEqual(p);
    expect(writeAuditParams(out, NONE)).toEqual([['view', 'x']]);
    expect(readAuditParams([])).toEqual(NONE);
  });

  it.each([
    ['actor', 'a b'],
    ['token', '../x'],
    ['subject', 'x'.repeat(65)],
    ['change', 'made'],
    ['kind', 'toString'],
    ['resource', 'planet:mars'],
    ['resource', 'board'],
    ['resource', 'board:'],
    ['resource', `board:${'é'.repeat(101)}`],
    ['entry', '12x'],
    ['entry', '1'.repeat(18)],
  ])('leaves out a %s that can’t be one: %s', (k, v) => {
    expect(readAuditParams([[k, v]])).toEqual(NONE);
  });
});
