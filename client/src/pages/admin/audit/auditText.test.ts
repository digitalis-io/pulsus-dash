/** `unit:audit-words` (#992, ENT-018): every action has a sentence, named or not, and a diff says what is now, and what was only where it knows that. */
import { describe, expect, it } from 'vitest';
import type { AuditAction, AuditEntry } from '../../../api/audit';
import { auditActions, auditKinds, auditThings } from '../../../i18n/messages.audit';
import { AUDIT_KINDS } from '../../../state/useAuditParams';
import { beside, pageOf, place, reasonOf, sentence } from './auditText';
import { thing } from './words';
import { ApiError } from '../../../api/types';

const WHEN = { now: Date.UTC(2026, 10, 19, 13, 3), timeZone: 'Europe/London' };
const entry = (action: string, kind: string, more: Partial<AuditEntry> = {}): AuditEntry => ({
  id: '1',
  at: '2026-11-19T12:00:00Z',
  actor: { kind: 'system', name: 'System' },
  action: action as AuditAction,
  change: 'change',
  resource: { kind, id: 'x' },
  hasDiff: false,
  withheld: false,
  ...more,
});
const named = (name: string, id = 'x') => ({ resource: { kind: 'board', id, name, exists: true } });

describe('unit:audit-words', () => {
  it('has whole sentences for every action, with a name and without', () => {
    for (const action of Object.keys(auditActions)) {
      const kind = AUDIT_KINDS.find((k) => action.startsWith(k)) ?? 'organisation';
      for (const name of [undefined, 'N', '']) {
        const resource = { kind, id: 'x', ...(name === undefined ? {} : { name }) };
        const s = sentence(entry(action, kind, { resource }));
        expect(s, action).toMatch(/^[A-Z].*[^ :]$/);
        expect(s, action).not.toMatch(/[{}]|undefined|\./);
      }
    }
    for (const k of AUDIT_KINDS)
      expect([auditThings[k].length, auditKinds[k] !== '']).toEqual([2, true]);
  });

  it.each([
    ['alert_history', 'the alert history', 'from 3 to 9 months'],
    ['eval_health', 'the health of alert evaluations', 'from 3 to 9 days'],
    ['audit', 'the audit log', 'from 3 to 9 months'],
    ['planets', 'the data “planets”', 'from 3 to 9'],
  ])('tells the kinds of kept data apart: %s', (id, what, how) => {
    const resource = { kind: 'retention_policy', id, exists: true };
    const e = entry('retention_policy.update', 'retention_policy', {
      resource,
      values: { from: 3, to: 9 },
    });
    expect([sentence(e), beside(e, WHEN)]).toEqual([`Changed how long ${what} is kept`, how]);
    expect(sentence({ ...e, action: 'retention_policy.converge' })).toBe(
      `Finished tidying up ${what}`,
    );
  });

  it('names what a newer server knows as it is, and nothing of an object’s own', () => {
    expect(sentence(entry('planet.land', 'planet'))).toBe('planet.land: planet');
    expect(thing({ kind: 'constructor' })).toBe('constructor');
    expect(sentence(entry('toString', 'board', named('{it} {name}')))).toBe(
      'toString: the board {it} {name}',
    );
  });

  it.each<[string, string, Record<string, unknown>, string]>([
    ['user.update', 'user', { role: ['viewer', 'admin'] }, 'from Viewer to Admin'],
    ['user.update', 'user', { active: false, name: true }, 'disabled, a new name'],
    ['user.update', 'user', { name: ['Vic', 'Vi'] }, 'from “Vic” to “Vi”'],
    ['user.update', 'user', { active: true }, 'enabled'],
    ['silence.create', 'silence', { until: Date.UTC(2026, 10, 19, 15, 0) }, 'until 15:00'],
    ['silence.end', 'silence', { until: 1 }, ''],
    ['session.close', 'user', { everywhere: true }, 'on every device'],
    ['retention_policy.update', 'retention_policy', { from: 1, to: 2 }, 'from 1 to 2'],
    [
      'service_account.update',
      'service_account',
      { role: ['viewer', 'admin'], active: false },
      'from Viewer to Admin, disabled',
    ],
    ['audit.export', 'organisation', { format: 'jsonl', filter: {} }, 'as lines of JSON'],
    ['board.update', 'board', {}, ''],
  ])('says beside %s of %s what matters most', (action, kind, values, want) => {
    expect(beside(entry(action, kind, { values }), WHEN)).toBe(want);
  });

  it('leads to what is there and has a page', () => {
    const at = (kind: string, id: string, exists?: boolean) =>
      pageOf({ kind, id, ...(exists === undefined ? {} : { exists }) }, 'ada');
    expect(at('board', 'a/b', true)).toBe('board/a%2Fb');
    expect(at('alert_rule', 'r', true)).toBe('alerts/rules/r');
    expect([at('board', 'a', false), at('secret', 's', true), at('annotation', 'n')]).toEqual([
      null,
      null,
      null,
    ]);
  });

  it('a thing of somebody’s Personal area opens to them alone', () => {
    const resource = { kind: 'board', id: 'b', exists: true, owner: { id: 'ada', name: 'Ada' } };
    expect([pageOf(resource, 'ada'), pageOf(resource, 'ben')]).toEqual(['board/b', null]);
  });

  it('with sign-in off everybody has the one Personal area, whose owner the server names by another id', () => {
    const owner = { id: '00000000-0000-0000-0000-000000000001', name: 'Local user' };
    const resource = { kind: 'board', id: 'b', exists: true, owner };
    expect([pageOf(resource, 'local'), pageOf(resource, 'ada')]).toEqual(['board/b', null]);
    const ofAda = { ...resource, owner: { id: 'ada', name: 'Ada' } };
    expect(pageOf(ofAda, 'local')).toBeNull();
  });

  it('says whose Personal area a thing is in now, or was in last', () => {
    const at = (exists: boolean, name: string) =>
      place({ kind: 'board', id: 'b', exists, owner: { id: 'ada', name } });
    expect([at(true, 'Ada'), at(true, ''), at(false, 'Ada')]).toEqual([
      'now in the Personal area of Ada',
      'now in the Personal area of somebody',
      'last in the Personal area of Ada',
    ]);
    expect(place({ kind: 'board', id: 'b', exists: true })).toBe('');
  });

  it('finds the reason of a refusal', () => {
    const e = new ApiError('unavailable', 'x', { detail: { hint: { reason: 'audit.slow' } } });
    expect([reasonOf(e), reasonOf(new Error('x')), reasonOf(null)]).toEqual(['audit.slow', '', '']);
  });
});
