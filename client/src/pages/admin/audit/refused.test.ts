/** `unit:audit-refused` (#992, ENT-017): what was refused, of whom, how often, why and from where; one and many. */
import { describe, expect, it } from 'vitest';
import type { AuditAction, AuditEntry } from '../../../api/audit';
import { beside, sentence } from './auditText';
import { refusedLines, refusedOf } from './refused';

const FROM = Date.UTC(2026, 10, 19, 12, 40);
const WHEN = { now: FROM, timeZone: 'Europe/London' };
const entry = (
  action: AuditAction,
  id: string,
  name: string | undefined,
  values: Record<string, unknown>,
  actor: AuditEntry['actor'] = { kind: 'nobody', name: 'Unknown' },
): AuditEntry => ({
  id: '1',
  at: '2026-11-19T12:45:00Z',
  actor,
  action,
  change: 'access',
  resource: { kind: 'user', id, ...(name === undefined ? {} : { name }) },
  hasDiff: true,
  withheld: false,
  values: { from: FROM, to: FROM + 290_000, reasons: { failed: 1 }, ...values },
});
const VIC = { kind: 'user', id: 'u-vic', name: 'Vic' } as const;
const ROLE = { reasons: { 'board.write': 3, 'token.not_allowed': 2 } };
const TOKEN = { reasons: { 'token.not_allowed': 5 } };

describe('unit:audit-refused', () => {
  it.each([
    [entry('sign_in.refused', 'u', 'Ada', { count: 412 }), '412 sign-ins as Ada were refused'],
    [entry('sign_in.refused', 'u', 'Ada', { count: 1 }), 'A sign-in as Ada was refused'],
    [entry('sign_in.refused', 'u', undefined, { count: 2 }), '2 sign-ins as a user were refused'],
    [
      entry('sign_in.refused', '', undefined, { count: 3 }),
      '3 sign-ins with an unknown e-mail were refused',
    ],
    [
      entry('sign_in.refused', '', undefined, { count: 1 }),
      'A sign-in with an unknown e-mail was refused',
    ],
    [
      entry('sign_in.refused', '', undefined, { count: 1200, others: 490 }),
      '1,200 sign-ins of 490 others were refused',
    ],
    [
      entry('sign_in.refused', '', undefined, { count: 1, others: 1 }),
      'A sign-in of 1 other was refused',
    ],
    [
      entry('token.refused', 't', 'production', { count: 3 }),
      'The token production was refused 3 times',
    ],
    [
      entry('token.refused', 't', 'production', { count: 1 }),
      'The token production was refused once',
    ],
    [entry('token.refused', 't', undefined, { count: 3 }), 'A token was refused 3 times'],
    [
      entry('token.refused', '', undefined, { count: 40 }),
      '40 requests with an unknown token were refused',
    ],
    [
      entry('token.refused', '', undefined, { count: 1 }),
      'A request with an unknown token was refused',
    ],
    [
      entry('token.refused', '', undefined, { count: 9, others: 2 }),
      '9 requests with the tokens of 2 others were refused',
    ],
    [
      entry('access.refused', 'o', undefined, { count: 5, ...ROLE }, VIC),
      'Vic was refused 5 times: the role isn’t enough',
    ],
    [
      entry('access.refused', 'o', undefined, { count: 5, ...TOKEN }, VIC),
      'Vic was refused 5 times: not allowed with a token',
    ],
    [
      entry('access.refused', 'o', undefined, { count: 1, ...ROLE }, VIC),
      'Vic was refused once: the role isn’t enough',
    ],
    [
      entry('access.refused', 'o', undefined, { count: 9, others: 490, ...ROLE }),
      '9 requests of 490 others were refused: the role isn’t enough',
    ],
  ])('%#', (e, says) => {
    expect(sentence(e)).toBe(says);
  });

  it('says when, why and from where, what came most first', () => {
    const e = entry('sign_in.refused', 'u', 'Ada', {
      count: 1412,
      reasons: { failed: 9, throttled: 1403 },
      addresses: [
        { address: '192.0.2.7', atLeast: 1390 },
        { address: '2001:db8::/64', atLeast: 1 },
      ],
      moreAddresses: true,
    });
    const r = refusedOf(e);
    if (r === null) throw new Error('not one');
    expect(refusedLines(r, 'Europe/London')).toEqual([
      'From 12:40:00 to 12:44:50',
      'Too many attempts: 1,403',
      'Wrong password or unknown person: 9',
      'From 192.0.2.7: at least 1,390',
      'From 2001:db8::/64: at least 1',
      'And from other addresses',
    ]);
    expect(beside(e, WHEN)).toBe('from several addresses');
    const role = refusedOf(entry('access.refused', 'o', undefined, { count: 3, ...ROLE }, VIC));
    expect(role === null ? [] : refusedLines(role, 'Europe/London').slice(1)).toEqual([
      'Without the permission board.write: 3',
      'Not allowed with a token: 2',
    ]);
  });

  it('names one address beside the sentence, and nothing where none is known', () => {
    const one = { addresses: [{ address: '192.0.2.7', atLeast: 3 }], moreAddresses: false };
    expect(beside(entry('token.refused', '', undefined, { count: 3, ...one }), WHEN)).toBe(
      'from 192.0.2.7',
    );
    expect(beside(entry('token.refused', '', undefined, { count: 3, addresses: [] }), WHEN)).toBe(
      '',
    );
    expect(beside(entry('token.refused', '', undefined, { count: 3 }), WHEN)).toBe('');
  });

  it('leaves every other entry, and one without numbers, to the other words', () => {
    expect(refusedOf(entry('user.update', 'u', 'Ada', { count: 1 }))).toBeNull();
    const old = entry('sign_in.refused', 'u', 'Ada', {});
    expect([refusedOf(old), sentence(old)]).toEqual([null, 'Refused a sign-in']);
  });
});
