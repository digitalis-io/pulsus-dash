/** A test send's answer in words (#763 §4.6, ALR-061). */
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/types';
import { failedText, refusedText, resultText, type TestResult } from './testResult';

const r = (over: Readonly<Record<string, unknown>>): TestResult => ({
  outcome: 'failed',
  integration: 's1',
  kind: 'slack',
  job: 'j',
  ...over,
});
const text = (over: Readonly<Record<string, unknown>>): string => resultText(r(over), 10).text;

/** The enum of a member of `ContactPointTestResult` in the API document. */
function members(name: string): string[] {
  const yaml = readFileSync(join(process.cwd(), '..', 'api', 'openapi.yaml'), 'utf8');
  const block = yaml.slice(yaml.indexOf('    ContactPointTestResult:'));
  const list = new RegExp(`\\n {8}${name}: \\{[^\\n]*enum: \\[([^\\]]+)\\]`).exec(block)?.[1] ?? '';
  return list.split(', ');
}

describe('test results (#763 §4.6)', () => {
  it('says what was sent and shows the details', () => {
    const ok = r({
      outcome: 'success',
      latencyMs: 182,
      status: 200,
      contentKind: 'text',
      responseLength: 2,
    });
    expect(resultText(ok, 10)).toEqual({
      tone: 'ok',
      text: 'Sent. Slack answered 200 in 182 ms. Look for a message marked TEST.',
      details: 'status 200, answered with text, 2 bytes',
    });
    expect(resultText(r({ outcome: 'pending' }), 10)).toMatchObject({
      tone: 'unknown',
      text: 'No answer within 10 s. It may still have arrived.',
    });
  });

  it.each([
    [401, 'refused the credential'],
    [403, 'refused the credential'],
    [404, 'no longer exists'],
    [410, 'no longer exists'],
    [429, 'limiting requests'],
    [302, 'Redirects are not followed'],
    [500, 'error of its own'],
    [400, 'refused the message'],
  ])('http %d', (status, part) => {
    expect(text({ class: 'http_status', status })).toContain(part);
  });

  it('has the texts of a kind first', () => {
    const teams = r({ kind: 'teams', outcome: 'success', status: 202, latencyMs: 90 });
    expect(resultText(teams, 10).text).toContain('see the flow’s run history');
    const paged = text({ kind: 'pagerduty', outcome: 'success', status: 202, latencyMs: 90 });
    expect(paged).toMatch(/opened an incident marked TEST.*until you resolve it in PagerDuty/);
    expect(text({ kind: 'pagerduty', class: 'http_status', status: 400 })).toContain(
      'Check the integration key',
    );
    const io = { kind: 'incidentio' };
    expect(text({ ...io, outcome: 'success', status: 202, latencyMs: 90 })).toBe(
      'Sent in 90 ms. incident.io accepted it: look for an alert marked TEST on the source’s page, and resolve it there.',
    );
    expect(text({ ...io, class: 'http_status', status: 402 })).toBe(
      'incident.io refused it (402): the account has no credits left for this. Nobody is paged until that is fixed.',
    );
    expect(text({ ...io, class: 'http_status', status: 401 })).toBe(
      'incident.io refused the credential (401).',
    );
    const smtp = { kind: 'email', class: 'smtp_reply' };
    expect(text({ ...smtp, status: 535 })).toContain('refused the sign-in');
    expect(text({ ...smtp, status: 550 })).toBe('The mail server refused it (550).');
    expect(text(smtp)).toContain('does not support these settings');
  });

  it('says what Jira did with a test, and which field to add (#757)', () => {
    const jira = (over: Readonly<Record<string, unknown>>): string =>
      text({ kind: 'jira', class: 'http_status', status: 400, ...over });
    for (const status of [201, 204]) {
      expect(jira({ outcome: 'success', status })).toBe(
        'Jira works: a ticket marked TEST was made and moved to its resolved status.',
      );
    }
    const field = (f: string, settings?: Record<string, unknown>): string =>
      resultText(
        r({ kind: 'jira', class: 'http_status', status: 400, reason: 'ticket_field', field: f }),
        10,
        settings,
      ).text;
    expect(field('customfield_10042')).toBe(
      'Jira did not take the ticket: the field customfield_10042 is missing or not allowed. Correct it here, or add it under Advanced, Extra fields.',
    );
    expect(field('labels')).toBe(
      'Ask a Jira administrator to add labels to the project’s create screen.',
    );
    expect(field('priority')).toBe(
      'This project does not take our priority. Set Priority to Don’t set.',
    );
    expect(field('priority', { priority: 'none' })).toContain('the field priority is missing');
    expect(jira({ status: 401 })).toBe(
      'Jira refused the sign-in (401). Check the token, and with Jira Cloud its email: tokens expire.',
    );
    expect(jira({ status: 403 })).toBe(
      'Jira did not allow it (403). Check the token’s scopes, read:jira-user too, and what the account may do in the project.',
    );
    const stuck = jira({ status: 200, reason: 'ticket_not_closed' });
    expect(stuck).toBe(
      'Jira could not move the ticket to its resolved status. Check its name, and that the workflow allows it from every status without required fields, and that the account may move tickets. The test ticket is still open: close it in Jira.',
    );
    // The ticket was made, then something else failed: the cause, and that it is open (review r1 #6).
    expect(jira({ status: 503, reason: 'ticket_open' })).toBe(
      'Jira had an error of its own (503). Try again later. The test ticket is still open: close it in Jira.',
    );
    expect(jira({ class: 'timeout', status: undefined, reason: 'ticket_open' })).toMatch(
      /^No answer in time\..*The test ticket is still open/,
    );
    // The create itself lost its answer: nobody knows.
    const maybe = /A ticket marked TEST may be open in Jira: look there\.$/;
    expect(jira({ class: 'timeout', status: undefined })).toMatch(maybe);
    expect(jira({ status: 502 })).toMatch(maybe);
    expect(jira({ outcome: 'pending', class: undefined, status: undefined })).toMatch(maybe);
    expect(jira({ status: 429 })).not.toMatch(/TEST/);
    expect(text({ class: 'timeout' })).not.toMatch(/TEST/);
    expect(failedText({ kind: 'jira', class: 'timeout' })).not.toMatch(/TEST/);
    // Of a message, not a test: nothing of a test ticket, and the reason before the status.
    const failure = { kind: 'jira', class: 'http_status', status: 503 };
    expect(failedText({ ...failure, reason: 'ticket_not_closed' })).toMatch(/may move tickets\.$/);
    expect(jira({ status: 400 })).toBe('Jira refused the message (400).');
  });

  it('has words for every class and reason of the API, never their names', () => {
    const classes = members('class');
    const reasons = members('reason');
    expect(classes.length).toBeGreaterThan(10);
    expect(reasons.length).toBeGreaterThan(8);
    const egress = (x: string): boolean => x.startsWith('egress_');
    const ticket = (x: string): boolean => x.startsWith('ticket_');
    const classOf = (x: string): string =>
      egress(x) ? 'internal' : ticket(x) ? 'http_status' : 'not_sent';
    const all = [
      ...classes.map((c) => [c, text({ class: c })] as const),
      ...reasons.map(
        (x) => [x, text({ class: classOf(x), status: 400, reason: x, field: 'project' })] as const,
      ),
    ];
    for (const [name, words] of all) {
      expect(words, name).toMatch(/^[A-Z].*\.$/);
      if (name.includes('_')) expect(words).not.toContain(name);
    }
    // Only an unknown class falls back to the unknown text.
    const unknown = text({ class: 'unknown' });
    const others = classes.filter((c) => !['unknown', 'http_status', 'not_sent'].includes(c));
    for (const c of others) expect(text({ class: c }), c).not.toBe(unknown);
    for (const x of reasons.filter(
      (y) => y !== 'outcome_unknown' && y !== 'internal' && classOf(y) === 'not_sent',
    )) {
      expect(text({ class: 'not_sent', reason: x }), x).toContain('Nothing was sent');
    }
  });

  it.each([
    ['egress_address', /blocks this address.*may be able to.*egress\.exceptions/],
    ['egress_host', /only allows listed hosts.*egress\.allow_hosts/],
    ['egress_mode', /turned sending off.*egress\.mode/],
  ])('says what the egress policy blocked and who can allow it: %s (#767)', (reason, words) => {
    expect(text({ class: 'internal', reason })).toMatch(words);
    expect(text({ class: 'internal', reason })).toMatch(/operator/);
  });

  it('asks for https, whatever the operator may allow (#767)', () => {
    expect(text({ class: 'internal', reason: 'egress_scheme' })).toBe('Use an https URL.');
  });

  it('says that a webhook’s refused address may be its token URL’s (#767)', () => {
    const of = (kind: string, reason: string): string => text({ kind, class: 'internal', reason });
    for (const reason of ['egress_address', 'egress_host']) {
      expect(of('webhook', reason)).toBe(
        `${of('slack', reason)} With OAuth2 it can be the token URL.`,
      );
    }
    expect(of('webhook', 'egress_scheme')).toBe(of('slack', 'egress_scheme'));
  });

  it('keeps the text of an internal failure for a reason it does not know (#767)', () => {
    const today = text({ class: 'internal' });
    expect(today).toContain('could not be sent');
    expect(text({ class: 'internal', reason: 'egress_other' })).toBe(today);
    expect(text({ class: 'internal', reason: 'constructor' })).toBe(today);
  });

  it('explains a test that was refused', () => {
    const hint = (reason: string): ApiError =>
      new ApiError('conflict', 'm', { detail: { hint: { reason } } });
    expect(refusedText(hint('test_running')).text).toContain('already running');
    expect(refusedText(hint('integration_disabled')).text).toContain('enable it');
    expect(refusedText(hint('delivery_disabled')).text).toContain('turned off');
    expect(refusedText(hint('test_timeout')).text).toContain('Nothing was sent');
    expect(refusedText(new ApiError('network', 'm'))).toMatchObject({ tone: 'unknown' });
    expect(refusedText(new ApiError('invalid', 'm')).text).toContain('correct the settings');
  });
});
