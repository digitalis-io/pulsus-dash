/** What the Health card and the list say of a contact point (#765 §4.3, ALR-060, ALR-068). */
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  failureText,
  healthMark,
  hourText,
  markedNames,
  weekText,
  type Failure,
  type Week,
} from './week';

const NOW = Date.UTC(2026, 11, 22, 12, 0);
const TODAY = Date.UTC(2026, 11, 22, 8, 2);

const failure = (over: Partial<Failure> = {}): Failure => ({
  at: TODAY,
  integration: 's1',
  kind: 'slack',
  class: 'http_status',
  status: 429,
  ...over,
});
const week = (over: Partial<Week> = {}): Week => ({
  sent: 212,
  failed: 1,
  lastFailure: failure(),
  integrations: [],
  ...over,
});
const line = (over: Partial<Week> = {}): string => weekText(week(over), NOW, 'UTC');

/** The enum of a member of `DeliveryFailure` in the API document. */
function members(name: string): string[] {
  const yaml = readFileSync(join(process.cwd(), '..', 'api', 'openapi.yaml'), 'utf8');
  const block = yaml.slice(yaml.indexOf('    DeliveryFailure:'));
  const list = new RegExp(`\\n {8}${name}: \\{[^\\n]*enum: \\[([^\\]]+)\\]`).exec(block)?.[1] ?? '';
  return list.split(', ');
}

describe('the last 7 days', () => {
  it('names the one failure, with its time today or its day', () => {
    expect(line()).toBe('Last 7 d: 212 sent · 1 failed (Slack 429 at 08:02)');
    const at = Date.UTC(2026, 10, 15, 8, 2);
    expect(line({ lastFailure: failure({ at }) })).toBe(
      'Last 7 d: 212 sent · 1 failed (Slack 429 at 15 Nov 08:02)',
    );
  });

  it('calls it the latest of several', () => {
    expect(line({ failed: 5 })).toBe('Last 7 d: 212 sent · 5 failed (latest: Slack 429 at 08:02)');
  });

  it('leaves out what there is not', () => {
    const noStatus: Partial<Failure> = failure({ class: 'timeout' });
    delete noStatus.status;
    expect(line({ lastFailure: noStatus as Failure })).toBe(
      'Last 7 d: 212 sent · 1 failed (Slack at 08:02)',
    );
    const none = week({ failed: 0 });
    delete none.lastFailure;
    expect(weekText(none, NOW, 'UTC')).toBe('Last 7 d: 212 sent · 0 failed');
  });

  it('says since when it counts while that is less than 7 days', () => {
    expect(line({ since: Date.UTC(2026, 11, 20, 14, 0), failed: 0 })).toBe(
      'Since 20 Dec 14:00: 212 sent · 0 failed',
    );
  });
});

describe('the last hour', () => {
  it('counts tries apart from messages', () => {
    expect(hourText({ delivered: 1, failed: 2, unsent: 0 })).toBe(
      'Last hour: 1 sent, 2 failed tries',
    );
    expect(hourText({ delivered: 1, failed: 1 })).toBe('Last hour: 1 sent, 1 failed try');
    expect(hourText({ delivered: 0, failed: 1, unsent: 1 })).toBe(
      'Last hour: 0 sent, 0 failed tries, 1 message not sent',
    );
    expect(hourText({ delivered: 0, failed: 3, unsent: 2 })).toBe(
      'Last hour: 0 sent, 1 failed try, 2 messages not sent',
    );
  });

  it.each([
    [{ delivered: 9, failed: 0 }, true, 'lastFailed'],
    [null, true, 'lastFailed'],
    [{ delivered: 0, failed: 2 }, false, 'everyTry'],
    [{ delivered: 1, failed: 2, unsent: 0 }, false, 'someTries'],
    [{ delivered: 0, failed: 2, unsent: 1 }, false, 'everyTry'],
    [{ delivered: 0, failed: 1, unsent: 1 }, false, 'noneSent'],
    [{ delivered: 4, failed: 1, unsent: 1 }, false, 'someUnsent'],
    [{ delivered: 4, failed: 0, unsent: 0 }, false, 'healthy'],
    [{ delivered: 0, failed: 0, unsent: 0 }, false, 'unknown'],
    [null, false, null],
  ] as const)('%j, marked %s: %s', (hour, marked, want) => {
    expect(healthMark(hour, marked)).toBe(want);
  });
});

it('names each marked kind once, in order, unless every enabled one is marked', () => {
  const all = [
    { uid: 'a', kind: 'slack', disabled: false },
    { uid: 'b', kind: 'email', disabled: false },
    { uid: 'c', kind: 'slack', disabled: false },
    { uid: 'd', kind: 'webhook', disabled: true },
  ];
  expect(markedNames(all, ['c', 'a'])).toEqual(['Slack']);
  expect(markedNames(all, ['b', 'a'])).toEqual(['Slack', 'Email']);
  expect(markedNames(all, ['a', 'b', 'c'])).toEqual([]);
  expect(markedNames(all, ['d'])).toBeNull();
  expect(markedNames(all, [])).toBeNull();
});

describe('the reason of the latest failure', () => {
  const text = (over: Readonly<Record<string, unknown>>): string => {
    const f = failure();
    delete f.status;
    return failureText({ ...f, ...over });
  };

  it.each([
    [{ class: 'http_status', status: 429 }, 'Slack was limiting requests (429).'],
    [{ class: 'http_status', status: 503 }, 'Slack had an error of its own (503).'],
    [{ class: 'http_status', status: 404 }, 'This address no longer exists (404).'],
    [{ class: 'not_sent', reason: 'expired' }, 'It could not be sent before its time ran out.'],
    [
      { class: 'not_sent', reason: 'secrets_unavailable' },
      'Nothing was sent: the saved secrets could not be read.',
    ],
    [
      { class: 'not_sent', reason: 'redaction_unavailable' },
      'Nothing was sent: the redaction rules could not be read.',
    ],
    [
      { class: 'not_sent', reason: 'subscription_gone' },
      'Nothing was sent: the browser’s subscription has ended. Add a new one.',
    ],
    [
      { class: 'not_sent', reason: 'integration_disabled' },
      'Nothing was sent: the integration was disabled.',
    ],
  ])('%j', (over, want) => {
    expect(text(over)).toBe(want);
  });

  it('is words for every class and reason, and none asks for another try', () => {
    const [classes, reasons] = [members('class'), members('reason')];
    expect(classes.length).toBeGreaterThan(10);
    expect(reasons).toContain('secrets_unavailable');
    // Only `internal` may be worded as a server error (review r2 #1).
    const server = text({ class: 'not_sent', reason: 'internal' });
    for (const reason of reasons.filter((r) => r !== 'internal' && !r.startsWith('egress'))) {
      expect(text({ class: 'not_sent', reason }), reason).not.toBe(server);
    }
    const said = [
      ...classes.map((c) => text({ class: c })),
      ...reasons.map((r) => text({ class: 'not_sent', reason: r })),
      ...reasons
        .filter((r) => r.startsWith('egress'))
        .map((r) => text({ class: 'internal', reason: r })),
      ...[400, 401, 404, 408, 429, 500].map((status) => text({ class: 'http_status', status })),
      text({ kind: 'email', class: 'smtp_reply', status: 550 }),
    ];
    for (const s of said) {
      expect(s).toMatch(/^[A-Z].*\.$/);
      expect(s).not.toMatch(/undefined|[Tt]ry again/);
      for (const name of [...classes, ...reasons]) {
        if (name.includes('_')) expect(s).not.toContain(name);
      }
    }
  });
});
