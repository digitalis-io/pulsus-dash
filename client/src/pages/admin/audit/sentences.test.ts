/**
 * `unit:audit-sentences` (ENT-019): the lines of the audit log's copy have the page's sentence, which the server makes from words of its own. This fixture is read on both sides
 * (`server/internal/auditlog/words_test.go`), so neither can change alone. After a change here write the new text into it, and change `words.go` as well.
 */
import { expect, it } from 'vitest';
import raw from '../../../../../wire/fixtures/audit/sentences.json?raw';
import type { AuditAction, AuditEntry } from '../../../api/audit';
import { auditActions } from '../../../i18n/messages.audit';
import { sentence } from './auditText';

interface Case {
  readonly action: string;
  readonly resource: AuditEntry['resource'];
  readonly who?: string;
  readonly values?: Readonly<Record<string, unknown>>;
  readonly text: string;
}
const cases = JSON.parse(raw) as readonly Case[];

it.each(cases.map((c) => [c.text, c] as const))('unit:audit-sentences: %s', (text, c) => {
  const entry: AuditEntry = {
    id: '1',
    at: '2026-11-19T12:00:00Z',
    actor: { kind: 'user', name: c.who ?? 'Ada' },
    action: c.action as AuditAction,
    change: 'change',
    resource: c.resource,
    hasDiff: false,
    withheld: false,
    ...(c.values === undefined ? {} : { values: c.values }),
  };
  expect(sentence(entry)).toBe(text);
});

it('unit:audit-sentences: has every action, with a name and without', () => {
  for (const action of Object.keys(auditActions))
    for (const isNamed of [true, false])
      expect(
        cases.some((c) => c.action === action && (c.resource.name !== undefined) === isNamed),
        action,
      ).toBe(true);
});
