/** The rule editor's word about a window that is too short for its data, and the rule that has no data at present. */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import type { AlertRuleSpec } from '../../alerts/spec';
import { engineWrapper } from '../../test/boardTestKit';
import { fakeEngine } from '../../test/fakeEngine';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { renderApp } from '../../test/renderApp';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));
vi.mock('../../editor/logqlEditor', () => import('../../test/fakeLogqlEditor'));
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const spec = (text: string): AlertRuleSpec => ({
  title: 'CPU',
  ownerTeam: 'payments',
  kind: 'threshold',
  queries: [{ ref: 'A', lang: 'promql', text }],
  condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
  interval: '1m',
  for: '10m',
  severity: 'SEV3',
});

async function open(api: StubApi, text: string) {
  const made = await api.createAlertRule(spec(text), 'a-key-of-its-own-000001');
  return renderApp(`/t/demo/alerts/rules/${made.uid}?from=now-1h&to=now&refresh=off`, {
    api,
    wrapper: engineWrapper(fakeEngine()),
  });
}

describe('a rule whose data arrives seldom', () => {
  it('says that the window is too short, and makes it longer only on the press', async () => {
    const api = new StubApi();
    const save = vi.spyOn(api, 'saveAlertRule');
    const { user } = await open(api, 'sum(rate(process_cpu_seconds_total[1m])) by (namespace)');
    const note = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-short-window="A"]');
      if (el === null) throw new Error('no note');
      return el;
    });
    expect(note.textContent).toContain(
      'In A, data for process_cpu_seconds_total arrives about every 30s: a window of 1m holds 2 samples.',
    );
    const status = () => document.querySelector('[data-rule-footer] [role="status"]')?.textContent;
    const clean = status();
    await user.click(within(note).getByRole('button', { name: 'Use 5m in A' }));
    await waitFor(() => {
      expect(document.querySelector('[data-short-window]')).toBeNull();
    });
    expect(status()).not.toBe(clean);
    await user.click(screen.getByRole('button', { name: /Save rule/ }));
    await waitFor(() => {
      expect(save).toHaveBeenCalled();
    });
    expect(save.mock.calls[0]?.[2].queries[0]?.text).toBe(
      'sum(rate(process_cpu_seconds_total[5m])) by (namespace)',
    );
  });

  it('says nothing of a window that is long enough', async () => {
    const api = new StubApi();
    const asked = vi.spyOn(api, 'previewAlertRule');
    await open(api, 'rate(http_requests_total[1m])');
    await waitFor(() => {
      expect(
        asked.mock.calls.some(([b]) => b.draft.queries[0]?.text.includes('count_over_time')),
      ).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(document.querySelector('[data-short-window]')).toBeNull();
  });
});

describe('a rule without data at present (T16-003)', () => {
  it.each([
    ['threshold', 'noData', 'No data'],
    ['threshold', 'noLines', 'No lines'],
    ['absence', 'noData', null],
  ] as const)('kind %s, %s', async (kind, lastEvalStatus, says) => {
    const api = new StubApi();
    const read = api.getAlertRule.bind(api);
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (uid, signal) => ({
      ...(await read(uid, signal)),
      kind,
      lastEvalStatus,
      lastEvalAt: Date.now(),
    }));
    await open(api, 'up');
    await screen.findByRole('button', { name: /Save rule/ });
    const chip = document.querySelector('[data-no-data-chip]')?.textContent;
    expect(chip).toBe(says === null ? undefined : `⊘ ${says} at the last check`);
  });

  it('says that the data of an alert that fires has stopped, and since when', async () => {
    const api = new StubApi();
    const read = api.getAlertRule.bind(api);
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (uid, signal) => ({
      ...(await read(uid, signal)),
      lastEvalStatus: 'noData' as const,
      dataStopped: { count: 1, since: Date.now() - 600_000 },
    }));
    await open(api, 'up');
    await screen.findByRole('button', { name: /Save rule/ });
    expect(document.querySelector('[data-data-stopped]')?.textContent).toMatch(
      /^● Firing, data stopped since (\d+ \w{3} )?\d\d:\d\d/,
    );
    expect(document.querySelector('[data-no-data-chip]')).toBeNull();
  });

  it('says what an alert has open outside that is over here, also of a paused rule', async () => {
    const api = new StubApi();
    const read = api.getAlertRule.bind(api);
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (uid, signal) => ({
      ...(await read(uid, signal)),
      paused: true,
      openOutside: { count: 1, since: Date.now() - 600_000, at: ['pagerduty' as const] },
    }));
    await open(api, 'up');
    await screen.findByRole('button', { name: /Save rule/ });
    expect(document.querySelector('[data-open-outside]')?.textContent).toMatch(
      /^Data stopped at .*\d\d:\d\d\. The incident at PagerDuty stays open until it is fine again or somebody closes it\.$/,
    );
  });
});

describe('when a rule was evaluated and changed', () => {
  const times = () => document.querySelector('[data-rule-times]');

  it('is on its own page, as the list leaves it out in a narrow window', async () => {
    const api = new StubApi();
    const { uid } = await api.createAlertRule(spec('up'), 'a-key-of-its-own-000002');
    api.setStubRuleState(uid, { state: 'normal', lastEvalAt: Date.now() - 150_000 });
    renderApp(`/t/demo/alerts/rules/${uid}`, { api, wrapper: engineWrapper(fakeEngine()) });
    await screen.findByRole('button', { name: /Save rule/ });
    expect(times()?.textContent).toMatch(/^Updated now.*Evaluated 2 min ago$/);
    const [updated, evaluated] = [...(times()?.children ?? [])].map((e) => e.getAttribute('title'));
    expect(updated).toMatch(/\d{4}, \d\d:\d\d/);
    expect(evaluated).toMatch(/\d{4}, \d\d:\d\d/);
  });

  it('says so of one that never was', async () => {
    await open(new StubApi(), 'up');
    await screen.findByRole('button', { name: /Save rule/ });
    expect(times()?.textContent).toMatch(/Never evaluated$/);
  });
});
