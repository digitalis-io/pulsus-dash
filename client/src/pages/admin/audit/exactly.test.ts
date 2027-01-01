/** `unit:audit-exactly` (#992, ENT-018): the exact change says what the diff says, nothing else, and leaves nothing out without a word. */
import { describe, expect, it } from 'vitest';
import type { AuditAction } from '../../../api/audit';
import { exactly } from './exactly';

const WHEN = { now: Date.UTC(2026, 10, 19, 13, 3), timeZone: 'Europe/London' };
const of = (action: string, id = 'x') => ({
  action: action as AuditAction,
  resource: { kind: action.split('.')[0] ?? '', id },
});
const op = (op: string, path: string, value?: unknown) => ({ op, path, value });
const MS = 2_000_000_000_000;

describe('unit:audit-exactly', () => {
  it.each<[string, string, unknown, string[]]>([
    [
      'what is now, and what was where a test has it',
      'alert_rule.update',
      [
        op('test', '/severity', 'SEV3'),
        op('replace', '/severity', 'SEV2'),
        op('replace', '/for', '5m'),
        op('remove', '/annotations/run_book'),
      ],
      [
        'Severity: from SEV3 to SEV2',
        'Waiting time is now 5m',
        'Annotations › run_book was removed',
      ],
    ],
    [
      'what a deleted thing was',
      'folder.delete',
      [
        op('add', '/rules', ['r-1']),
        op('test', '', { title: 'Payments', parent: 'root', boards: 2, folders: 0 }),
        op('remove', ''),
      ],
      ['Rules: r-1', 'Title was Payments', 'Parent was root', 'Boards was 2', 'Folders was 0'],
    ],
    [
      'what a deleted template was',
      'notification_template.delete',
      [op('test', '', { name: 'Short', text: '' }), op('replace', '', null)],
      ['Name was Short', 'Empty before: Text'],
    ],
    [
      'that a text was emptied, and what it was',
      'board.update',
      [
        op('replace', '/description', ''),
        op('test', '/title', 'A'),
        op('replace', '/title', ''),
        op('replace', '/tags', []),
        op('add', '/note', null),
      ],
      [
        'Description is empty now',
        'Title was A',
        'Title is empty now',
        'Tags is empty now',
        'Note was added, empty',
      ],
    ],
    [
      'an object in place of a text, and a test of something else',
      'board.update',
      [op('test', '/a', 'x'), op('replace', '/a', { b: 1 }), op('test', '/c', 2), op('move', '/d')],
      ['A was x', 'A › b is now 1', 'C: 2', '{"op":"move","path":"/d"}'],
    ],
    [
      'a number as it is, however large',
      'alert_rule.update',
      [op('replace', '/condition/value', MS), op('replace', '/title', '2026-11-19T15:00:00Z')],
      [`Condition › value is now ${String(MS)}`, 'Title is now 2026-11-19T15:00:00Z'],
    ],
    [
      'places in a list from 1, and a name that is a number as it is',
      'contact_point.update',
      [
        op('replace', '/integrations/0/settings/to/1', 'x'),
        op('replace', '/labels/404', 'x'),
        op('add', '/labels/team_name', 'y'),
      ],
      [
        'Integrations › 1 › settings › to › 2 is now x',
        'Labels › 404 is now x',
        'Labels › team_name was added: y',
      ],
    ],
    [
      'times where there are some',
      'silence.create',
      { until: MS, minutes: MS, schedule: { from: MS }, scope: { rules: ['a', 'b'] }, reason: '' },
      [
        'Until: 18 May 2033, 04:33:20',
        `Minutes: ${String(MS)}`,
        'Schedule › from: 18 May 2033, 04:33:20',
        'Scope › rules: a, b',
        'Empty: Reason',
      ],
    ],
    [
      'the end of a token',
      'token.create',
      { expires_at: '2026-11-19T15:00:00Z' },
      ['Valid until: 19 Nov 2026, 15:00:00'],
    ],
    [
      'the times of an event that is gone',
      'annotation.delete',
      [op('test', '', { at: MS, end_at: null, text: 'x' }), op('remove', '')],
      ['At was 18 May 2033, 04:33:20', 'Text was x', 'Empty before: End at'],
    ],
    [
      'the masking: versions, sets and switches',
      'redaction_policy.update',
      {
        from: 3,
        to: 4,
        protectedKeys: { added: ['a', 'b'], removed: [] },
        rules: { added: [], removed: [], changed: [], reordered: [] },
        detectors: { email: [true, false] },
      },
      ['From version 3 to 4', 'Detectors › email: from yes to no', 'Protected keys › added: a, b'],
    ],
    [
      'the first routing',
      'notification_policy.create',
      { from: 0, to: 1, routes: { added: null } },
      ['Version 1'],
    ],
    [
      'a user',
      'user.update',
      { role: ['viewer', 'admin'], name: true, active: false },
      ['Role: from Viewer to Admin', 'A new name', 'Disabled'],
    ],
    ['two values that aren’t old and new', 'secret.set', { tags: ['a', 'b'] }, ['Tags: a, b']],
    ['a diff without a part', 'sign_in.off', {}, ['The log has nothing more about it.']],
    ['no diff', 'board.delete', undefined, ['The log has nothing more about it.']],
  ])('says %s', (_, action, diff, says) => {
    expect(exactly(diff, of(action), WHEN)).toEqual(says);
  });

  it('says how long data is kept in what it is counted', () => {
    expect(
      exactly({ from: 30, to: 90 }, of('retention_policy.update', 'eval_health'), WHEN),
    ).toEqual(['From 30 to 90 days']);
  });

  it('cuts what is long, and says how much more there is', () => {
    const numbers = Array.from({ length: 25 }, (_, i) => i);
    const many = exactly(
      Object.fromEntries(numbers.map((i) => [`k${String(i)}`, i])),
      of('secret.set'),
      WHEN,
    );
    expect([many.length, many.at(-1)]).toEqual([21, 'and 5 more']);
    expect(exactly({ all: numbers }, of('secret.set'), WHEN)[0]).toMatch(/18, 19, and 5 more$/);
    expect(exactly({ text: 'x'.repeat(500) }, of('secret.set'), WHEN)[0]).toMatch(
      /^Text: x{200}…$/,
    );
  });
});
