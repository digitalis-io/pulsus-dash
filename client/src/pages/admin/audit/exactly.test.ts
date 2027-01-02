/** `unit:audit-exactly` (#992, ENT-018): the exact change says what the diff says, nothing else, and leaves nothing out without a word. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import type { AuditAction } from '../../../api/audit';
import { exactly } from './exactly';

const WHEN = { now: Date.UTC(2026, 10, 19, 13, 3), timeZone: 'Europe/London' };
const of = (action: string, id = 'x') => ({
  action: action as AuditAction,
  resource: {
    kind: action === 'audit.export' ? 'organisation' : (action.split('.')[0] ?? ''),
    id,
  },
});
const op = (op: string, path: string, value?: unknown) => ({ op, path, value });
const titles = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ uid: `b${String(i)}`, title: `Board ${String(i)}` }));
const MS = 2_000_000_000_000;

/**
 * Every place below a list or a map that a spec of the API can have, as a patch has it, with the numbers that a sentence has to name: the first
 * of a list is 1, and the name 404 in a map is 404.
 */
function placesOf(spec: string): ReadonlyMap<string, readonly string[]> {
  const file = join(process.cwd(), 'src/api/gen/schema.d.ts');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const member = (all: Iterable<ts.TypeElement>, name: string): ts.TypeNode => {
    for (const m of all)
      if (ts.isPropertySignature(m) && m.type !== undefined && m.name.getText(source) === name)
        return m.type;
    throw new Error(`no ${name} in the schema`);
  };
  const components = source.statements.find(
    (x): x is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(x) && x.name.text === 'components',
  );
  const schemas = member(components?.members ?? [], 'schemas');
  if (!ts.isTypeLiteralNode(schemas)) throw new Error('no schemas');
  const out = new Map<string, readonly string[]>();
  const walk = (n: ts.TypeNode, at: string, says: readonly string[], within: readonly string[]) => {
    const below = (to: ts.TypeNode, key: string, number: string): void => {
      out.set(`${at}/${key}`, [...says, number]);
      walk(to, `${at}/${key}`, [...says, number], within);
    };
    if (ts.isArrayTypeNode(n)) below(n.elementType, '0', '1');
    else if (ts.isTupleTypeNode(n)) for (const x of n.elements) below(x, '0', '1');
    else if (ts.isParenthesizedTypeNode(n)) walk(n.type, at, says, within);
    else if (ts.isUnionTypeNode(n) || ts.isIntersectionTypeNode(n))
      for (const x of n.types) walk(x, at, says, within);
    else if (ts.isIndexedAccessTypeNode(n)) {
      const name = n.indexType.getText(source).slice(1, -1);
      // Routes hold routes: each once is enough.
      if (!within.includes(name)) walk(member(schemas.members, name), at, says, [...within, name]);
    } else if (ts.isTypeLiteralNode(n))
      for (const m of n.members)
        if (ts.isIndexSignatureDeclaration(m)) below(m.type, '404', '404');
        else if (ts.isPropertySignature(m) && m.type !== undefined)
          walk(m.type, `${at}/${m.name.getText(source).replace(/['"]/g, '')}`, says, within);
  };
  walk(member(schemas.members, spec), '', [], [spec]);
  return out;
}

describe('unit:audit-exactly', () => {
  it.each([
    ['board', 'BoardSpec', '/panels/0/vis/thresholds/steps/0'],
    ['alert_rule', 'AlertRuleSpec', '/condition/windows/0'],
    ['contact_point', 'ContactPointWrite', '/integrations/0/settings/headers/0'],
    ['notification_policy', 'PolicyTree', '/routes/0/matchers/0'],
    ['notification_template', 'NotificationTemplateWrite', null],
    ['silence', 'SilenceInput', '/scope/rules/0'],
    ['saved_query', 'SavedQuerySpec', '/queries/0'],
  ])(
    'names every place in the spec of a %s: lists from 1, names as they are',
    (kind, spec, one) => {
      const places = placesOf(spec);
      expect([...places.keys()]).toEqual(one === null ? [] : expect.arrayContaining([one]));
      if (kind === 'alert_rule') expect(places.get('/vars/404/0')).toEqual(['404', '1']);
      for (const [path, numbers] of places) {
        const [says] = exactly([op('remove', path)], of(`${kind}.update`), WHEN);
        const named = (says ?? '').replace(/ was removed$/, '').split(' › ');
        expect([path, named.filter((x) => /^\d+$/.test(x))]).toEqual([path, numbers]);
      }
    },
  );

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
      'the second window as the second, and a variable by its own name',
      'alert_rule.update',
      [
        op('remove', '/condition/windows/1'),
        op('add', '/links/0/refs/1', 'B'),
        op('replace', '/vars/data_center/0', 'x'),
        op('add', '/varAll/teamName', '.*'),
      ],
      [
        'Condition › windows › 2 was removed',
        'Links › 1 › refs › 2 was added: B',
        'Vars › data_center › 1 is now x',
        'Var all › teamName was added: .*',
      ],
    ],
    [
      'the times of an export',
      'audit.export',
      { format: 'csv', filter: { from: MS, to: MS + 1000, before: `${String(MS)}000` } },
      [
        'Format: csv',
        'Filter › from: 18 May 2033, 04:33:20',
        'Filter › to: 18 May 2033, 04:33:21',
        'Filter › before: 18 May 2033, 04:33:20',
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
    [
      'a new name',
      'service_account.update',
      { name: ['ci', 'deploy'] },
      ['Name: from ci to deploy'],
    ],
    [
      'the boards of somebody who left',
      'user.boards_share',
      {
        boards: 3,
        folder: 'f',
        list: [
          { uid: 'a', title: 'A' },
          { uid: 'b', title: 'B' },
        ],
        more: 1,
      },
      ['Boards (3): A, B, and 1 more', 'Folder: f'],
    ],
    [
      'the boards of somebody who had more than an entry names',
      'user.boards_delete',
      { boards: 600, list: titles(500), more: 100 },
      [
        `Boards (600): ${titles(20)
          .map((b) => b.title)
          .join(', ')}, and 580 more`,
      ],
    ],
    [
      'those of somebody who had some more than a line has',
      'user.boards_delete',
      { boards: 21, list: titles(21) },
      [
        `Boards (21): ${titles(20)
          .map((b) => b.title)
          .join(', ')}, and 1 more`,
      ],
    ],
    [
      'a folder that crosses between the areas',
      'folder.move',
      [
        { op: 'test', path: '/area', value: 'personal' },
        { op: 'replace', path: '/area', value: 'shared' },
        { op: 'test', path: '/parent', value: 'personal' },
        { op: 'replace', path: '/parent', value: 'infra' },
      ],
      ['Area: from personal to shared', 'Parent: from personal to infra'],
    ],
    [
      'a board of many panels: where it is first, whatever is left out',
      'board.create',
      [
        {
          op: 'add',
          path: '',
          value: { panels: Array.from({ length: 30 }, (_, i) => ({ title: `P${String(i)}` })) },
        },
        { op: 'add', path: '/folder', value: 'payments' },
      ],
      [
        'In the folder payments',
        ...Array.from({ length: 19 }, (_, i) => `Panels › ${String(i + 1)} › title: P${String(i)}`),
        'and 11 more',
      ],
    ],
    [
      'a rule that starts paused',
      'alert_rule.import.create',
      [
        { op: 'add', path: '', value: { title: 'Lag' } },
        { op: 'add', path: '/paused', value: true },
      ],
      ['Starts paused', 'Title: Lag'],
    ],
    [
      'a rule that is back at the top, and runs',
      'alert_rule.restore',
      [
        { op: 'replace', path: '/title', value: 'Lag' },
        { op: 'replace', path: '/folder', value: 'root' },
        { op: 'replace', path: '/paused', value: false },
      ],
      ['At the top of Shared', 'Runs again', 'Title is now Lag'],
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
