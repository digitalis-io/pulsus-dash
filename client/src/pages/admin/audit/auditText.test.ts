/** `unit:audit-words` (#992, ENT-018): every action has a sentence, named or not, and a diff says what is now, and what was only where it knows that. */
import { describe, expect, it } from 'vitest';
import type { AuditAction, AuditEntry } from '../../../api/audit';
import { auditActions, auditKinds, auditThings } from '../../../i18n/messages.audit';
import { AUDIT_KINDS } from '../../../state/useAuditParams';
import { beside, exactly, pageOf, reasonOf, sentence } from './auditText';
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
    ['user.update', 'user', { active: true }, 'enabled'],
    ['silence.create', 'silence', { until: Date.UTC(2026, 10, 19, 15, 0) }, 'until 15:00'],
    ['silence.end', 'silence', { until: 1 }, ''],
    ['session.close', 'user', { everywhere: true }, 'on every device'],
    ['retention_policy.update', 'retention_policy', { from: 13, to: 25 }, 'from 13 to 25 months'],
    ['audit.export', 'organisation', { format: 'jsonl', filter: {} }, 'as lines of JSON'],
    ['board.update', 'board', {}, ''],
  ])('says beside %s of %s what matters most', (action, kind, values, want) => {
    expect(beside(entry(action, kind, { values }), WHEN)).toBe(want);
  });

  it('says of a patch what is now, and what was only where a test has it', () => {
    expect(
      exactly(
        [
          { op: 'test', path: '/severity', value: 'SEV3' },
          { op: 'replace', path: '/severity', value: 'SEV2' },
          { op: 'replace', path: '/groupWait', value: '30s' },
          { op: 'remove', path: '/labels/a~1b' },
          { op: 'add', path: '/integrations/1', value: { kind: 'slack', on: true, to: [] } },
          { op: 'replace', path: '/for', value: null },
        ],
        WHEN,
      ),
    ).toEqual([
      'Severity: from SEV3 to SEV2',
      'Group wait is now 30s',
      'Labels › a/b was removed',
      'Integrations › 2 › kind was added: slack',
      'Integrations › 2 › on was added: yes',
    ]);
  });

  it('says of an object each part, and of two values from which to which', () => {
    expect(
      exactly(
        {
          role: ['viewer', 'editor'],
          expires_at: '2026-11-19T15:00:00Z',
          scope: { rules: ['a', 'b', 'c'] },
          reason: '',
        },
        WHEN,
      ),
    ).toEqual(['Role: from viewer to editor', 'Valid until: 15:00', 'Scope › rules: a, b, c']);
    expect(exactly(undefined, WHEN)).toEqual([]);
    expect(exactly('x', WHEN)).toEqual([]);
  });

  it('cuts what is long, and says how much more there is', () => {
    const many = exactly(
      Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, i])),
      WHEN,
    );
    expect([many.length, many.at(-1)]).toEqual([21, 'and 5 more']);
    expect(exactly({ text: 'x'.repeat(500) }, WHEN)[0]).toHaveLength(207);
  });

  it('leads to what is there and has a page', () => {
    const at = (kind: string, id: string, exists?: boolean) =>
      pageOf({ kind, id, ...(exists === undefined ? {} : { exists }) });
    expect(at('board', 'a/b', true)).toBe('board/a%2Fb');
    expect(at('alert_rule', 'r', true)).toBe('alerts/rules/r');
    expect([at('board', 'a', false), at('secret', 's', true), at('annotation', 'n')]).toEqual([
      null,
      null,
      null,
    ]);
  });

  it('finds the reason of a refusal', () => {
    const e = new ApiError('unavailable', 'x', { detail: { hint: { reason: 'audit.slow' } } });
    expect([reasonOf(e), reasonOf(new Error('x')), reasonOf(null)]).toEqual(['audit.slow', '', '']);
  });
});
