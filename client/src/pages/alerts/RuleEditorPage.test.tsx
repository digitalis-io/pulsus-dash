/**
 * The rule editor (#528 §4, ALR-099): AC1 on the stub, Mod+S and the guard, the Explore prefill,
 * the conflict, the error summary and its targets, and the outcome-unknown create.
 */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routeModules } from '../../app/routeModules';
import { StubApi } from '../../api/StubApi';
import { ApiError, RuleManagedError, type AlertRule } from '../../api/types';
import type { AlertRuleSpec } from '../../alerts/spec';
import { queryHash } from '../../alerts/links/hash';
import { engineWrapper, panel } from '../../test/boardTestKit';
import { fakeEngine } from '../../test/fakeEngine';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { locationOf, renderApp } from '../../test/renderApp';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));
vi.mock('../../editor/logqlEditor', () => import('../../test/fakeLogqlEditor'));

// These type whole rules through the real editor fields: slow on a loaded host.
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  installResizeObserver();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const NEW = '/t/demo/alerts/rules/new?from=now-1h&to=now&refresh=off';
const A = 'sum(rate(http_requests_total{code=~"5.."}[5m]))';
const B = 'sum(rate(http_requests_total[5m]))';

const SPEC: AlertRuleSpec = {
  title: 'Checkout 5xx ratio',
  ownerTeam: 'payments',
  kind: 'threshold',
  queries: [
    { ref: 'A', lang: 'promql', text: A },
    { ref: 'B', lang: 'promql', text: B },
    { ref: 'C', lang: 'expression', text: 'A / B' },
  ],
  condition: { type: 'threshold', ref: 'C', op: 'above', value: 0.02 },
  interval: '1m',
  for: '5m',
  severity: 'SEV2',
};

function open(url: string, api = new StubApi()) {
  return renderApp(url, { api, wrapper: engineWrapper(fakeEngine()) });
}

const field = (name: string) => screen.findByRole('textbox', { name });

type User = ReturnType<typeof open>['user'];

/** Types `text` as a paste: query texts hold `{`, which `user.type` reads as a key. */
async function paste(user: User, el: HTMLElement, text: string) {
  await user.click(el);
  await user.paste(text);
}

/** Chooses the condition's query; nothing chooses it but the author (review r3 New 1). */
async function pickCondition(user: User, option: string) {
  await user.click(screen.getByRole('button', { name: /Condition query/ }));
  await user.click(await screen.findByRole('option', { name: option }));
}

async function typeAc1(user: User) {
  await user.type(await field('Title'), 'Checkout 5xx ratio');
  await user.type(await field('Owner team'), 'payments');
  await paste(user, await field('Query A'), A);
  await user.click(screen.getByRole('button', { name: 'Add query' }));
  await paste(user, await field('Query B'), B);
  await user.click(screen.getByRole('button', { name: 'Add expression' }));
  await user.type(await field('Expression C'), 'A / B');
  await pickCondition(user, 'C · A / B');
  await user.type(await field('Threshold value'), '0.02');
  await user.click(screen.getByRole('radio', { name: 'SEV2' }));
}

describe('editor AC1, keys, prefill (#528, ALR-099)', () => {
  it('saves a standalone rule as version 1', async () => {
    const api = new StubApi();
    const create = vi.spyOn(api, 'createAlertRule');
    const { user, router } = open(NEW, api);
    await typeAc1(user);
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(locationOf(router)).toMatch(/^\/t\/demo\/alerts\/rules\/r-1/);
    });
    expect(await screen.findByText(/^v1 ·/)).toBeTruthy();
    expect(screen.getAllByText('Standalone').length).toBeGreaterThan(0);
    expect(create).toHaveBeenCalledTimes(1);
    const spec = create.mock.calls[0]?.[0];
    expect(spec?.condition).toEqual({ type: 'threshold', ref: 'C', op: 'above', value: 0.02 });
    expect(spec?.queries.map((q) => q.text)).toEqual([A, B, 'A / B']);
    expect(spec).not.toHaveProperty('links');
    expect(localStorage.getItem('pulsus-dash.alerts.ownerTeam')).toBe('payments');
  });

  it('saves with Mod+S and guards a dirty draft', async () => {
    const api = new StubApi();
    const create = vi.spyOn(api, 'createAlertRule');
    const { user } = open(NEW, api);
    await typeAc1(user);
    await user.keyboard('{Control>}s{/Control}');
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    await screen.findByText(/^v1 ·/);
    await user.type(await field('Title'), ' edited');
    await user.click(screen.getByRole('link', { name: 'Boards' }));
    expect(await screen.findByRole('dialog', { name: 'Discard unsaved changes?' })).toBeTruthy();
  });

  it('keeps the condition query the author chose, current or not (review r3 New 1)', async () => {
    const api = new StubApi();
    const create = vi.spyOn(api, 'createAlertRule');
    const backtest = vi.spyOn(api, 'backtestChunk');
    const { user } = open(NEW, api);
    await user.type(await field('Title'), 'Checkout errors');
    await user.type(await field('Owner team'), 'payments');
    await paste(user, await field('Query A'), A);
    await user.click(screen.getByRole('button', { name: 'Add query' }));
    await paste(user, await field('Query B'), B);
    // Adding a query does not move the condition: it stays on A until the author chooses.
    expect(screen.getByRole('button', { name: /Condition query/ }).textContent).toContain('A');
    await pickCondition(user, 'B');
    // B again, now that it is current.
    await pickCondition(user, 'B');
    await user.click(screen.getByRole('button', { name: 'Add query' }));
    await paste(user, await field('Query C'), A);
    await user.type(await field('Threshold value'), '0.02');
    await user.click(screen.getByRole('radio', { name: 'SEV2' }));
    await waitFor(() => {
      expect(backtest.mock.calls.at(-1)?.[0].draft.queries.map((q) => q.ref)).toContain('C');
    });
    expect(backtest.mock.calls.at(-1)?.[0].draft.condition.ref).toBe('B');
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    expect(create.mock.calls[0]?.[0].condition.ref).toBe('B');
  });

  it('says what the variables of its queries are bound to (#888)', async () => {
    const api = new StubApi();
    const r = await api.createAlertRule({
      ...SPEC,
      vars: { q: ['timeout'], re: [] },
      varAll: { re: '(?:a|b)' },
    });
    open(`/t/demo/alerts/rules/${r.uid}`, api);
    expect(await screen.findByText('With q = “timeout”; re matches “a|b”')).toBeInTheDocument();
  });

  it('shows a data interval with Remove, and keeps it through other edits (#888 A3d)', async () => {
    const api = new StubApi();
    const r = await api.createAlertRule({
      ...SPEC,
      queries: SPEC.queries.map((q) => (q.ref === 'B' ? q : { ...q, scrapeMs: 60_000 })),
    });
    const update = vi.spyOn(api, 'saveAlertRule');
    const { user } = open(`/t/demo/alerts/rules/${r.uid}`, api);
    await field('Query A');
    // On A and on the expression C; B has none and shows none.
    expect(screen.getAllByText(/^Data interval 1m/)).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Remove the data interval of B' })).toBeNull();
    // Rate off and back rewrites A's entry: the interval stays.
    const off = screen.getAllByRole('checkbox', { name: 'Rate off' })[0] as HTMLElement;
    await user.click(off);
    await user.click(off);
    await user.click(screen.getByRole('button', { name: 'Remove the data interval of C' }));
    expect(screen.getAllByText(/^Data interval/)).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(update).toHaveBeenCalledTimes(1);
    });
    const saved = await api.getAlertRule(r.uid);
    expect([r.schemaVersion, saved.schemaVersion]).toEqual([2, 2]);
    expect(saved.spec.queries).toEqual(
      SPEC.queries.map((q) => (q.ref === 'A' ? { ...q, scrapeMs: 60_000 } : q)),
    );
  });

  it('shows no data interval for a rule without one (#888 A3d)', async () => {
    const api = new StubApi();
    const r = await api.createAlertRule(SPEC);
    open(`/t/demo/alerts/rules/${r.uid}`, api);
    await field('Query A');
    expect(screen.queryByText(/Data interval/)).toBeNull();
  });

  it('falls back to the first query when the condition’s query is removed', async () => {
    const { user } = open(NEW);
    await paste(user, await field('Query A'), A);
    await user.click(screen.getByRole('button', { name: 'Add query' }));
    await paste(user, await field('Query B'), B);
    await pickCondition(user, 'B');
    await user.click(screen.getByRole('button', { name: 'Remove B' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Condition query/ }).textContent).toContain('A');
    });
  });

  it('a custom annotation named summary stays a custom row (review r3 R3-2)', async () => {
    const { user } = open(NEW);
    await user.type(await field('Summary'), 'Checkout is failing');
    await user.click(await screen.findByRole('button', { name: 'Add annotation' }));
    await user.type(await field('Annotation name 4'), 'summary');
    await user.type(await field('Annotation value 4'), 'other');
    // Still a name field and a Remove button: the author can rename it…
    await user.clear(await field('Annotation name 4'));
    await user.type(await field('Annotation name 4'), 'summary_2');
    expect(((await field('Annotation name 4')) as HTMLInputElement).value).toBe('summary_2');
    await user.clear(await field('Annotation name 4'));
    await user.type(await field('Annotation name 4'), 'summary');
    // …or remove it, and the Summary row keeps its value.
    await user.click(screen.getByRole('button', { name: 'Remove annotation 4' }));
    expect(screen.queryByRole('textbox', { name: 'Annotation name 4' })).toBeNull();
    expect(((await field('Summary')) as HTMLInputElement).value).toBe('Checkout is failing');
  });

  it.each([
    ['a label', 'Add label', 'Label value 1'],
    ['an annotation', 'Add annotation', 'Annotation value 4'],
  ])(
    '%s value typed before its name counts as a change (review r2 New 2)',
    async (_, add, name) => {
      const { user, router } = open(NEW);
      await user.click(await screen.findByRole('button', { name: add }));
      await user.type(await field(name), 'payments');
      await user.click(screen.getByRole('link', { name: 'Boards' }));
      const dialog = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
      await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
      await user.clear(await field(name));
      await user.click(screen.getByRole('link', { name: 'Boards' }));
      await waitFor(() => {
        expect(router.state.location.pathname).toBe('/t/demo/boards');
      });
      expect(screen.queryByRole('dialog', { name: 'Discard unsaved changes?' })).toBeNull();
    },
  );

  it('reads the Explore prefill once from navigation state', async () => {
    const { router } = open('/t/demo/boards');
    const query = 'sum(count_over_time({app="x"}[1m]))';
    await act(async () => {
      await router.navigate(NEW, { state: { prefill: { lang: 'logql', query, rate: 'off' } } });
    });
    const a = await field('Query A');
    expect((a as HTMLTextAreaElement).value).toBe(query);
    expect(screen.getByRole('radio', { name: 'LogQL' }).getAttribute('aria-checked')).toBe('true');
    expect(locationOf(router)).not.toContain('count_over_time');
    await waitFor(() => {
      expect(router.state.location.state).toBeNull();
    });
  });

  it('the widened Explore prefill: value, entity, the series matcher, filters, window (#527)', async () => {
    const api = new StubApi();
    const backtest = vi.spyOn(api, 'backtestChunk');
    const create = vi.spyOn(api, 'createAlertRule');
    const { router, user } = open('/t/demo/boards', api);
    await act(async () => {
      await router.navigate(NEW, {
        state: {
          prefill: {
            lang: 'promql',
            query: 'up{job="checkout"}',
            rate: 'on',
            threshold: 1.2,
            entityId: 'checkout-api',
            series: { labels: { __name__: 'up', pod: 'a' } },
            filters: [{ label: 'env', value: 'prod' }],
          },
        },
      });
    });
    expect(((await field('Threshold value')) as HTMLInputElement).value).toBe('1.2');
    expect(screen.getByText('Entity checkout-api')).toBeTruthy();
    const matcher = screen.getByRole('checkbox', { name: 'Only this series: pod=a' });
    expect(matcher).not.toBeChecked();
    await user.type(await field('Title'), 'Checkout up');
    await user.type(await field('Owner team'), 'payments');
    // The prefilled query has run: the backtest reads it (#627), with Explore's filters.
    await waitFor(() => {
      expect(backtest).toHaveBeenCalled();
    });
    expect(backtest.mock.calls.at(-1)?.[0].draft).toMatchObject({
      queries: [{ ref: 'A', text: 'up{job="checkout"}' }],
      filters: [{ label: 'env', value: 'prod' }],
    });
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    expect(create.mock.calls[0]?.[0].filters).toEqual([{ label: 'env', value: 'prod' }]);
    expect(create.mock.calls[0]?.[0].condition).toMatchObject({ value: 1.2 });
  });

  it('the series matcher adds the series labels after the filters (#527)', async () => {
    const api = new StubApi();
    const create = vi.spyOn(api, 'createAlertRule');
    const { router, user } = open('/t/demo/boards', api);
    await act(async () => {
      await router.navigate(NEW, {
        state: {
          prefill: {
            lang: 'promql',
            query: 'up',
            threshold: 3,
            series: { labels: { __name__: 'up', pod: 'a', env: 'prod' } },
            filters: [{ label: 'env', value: 'prod' }],
          },
        },
      });
    });
    await user.click(
      await screen.findByRole('checkbox', { name: 'Only this series: pod=a, env=prod' }),
    );
    await user.type(await field('Title'), 'Up');
    await user.type(await field('Owner team'), 'payments');
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    expect(create.mock.calls[0]?.[0].filters).toEqual([
      { label: 'env', value: 'prod' },
      { label: 'pod', value: 'a' },
    ]);
  });

  it('keeps the draft through a conflict and saves mine', async () => {
    const api = new StubApi();
    const r = await api.createAlertRule(SPEC);
    const { user } = open(`/t/demo/alerts/rules/${r.uid}`, api);
    const title = await field('Title');
    await waitFor(() => {
      expect((title as HTMLInputElement).value).toBe(SPEC.title);
    });
    await user.type(title, ' mine');
    await api.saveAlertRule(r.uid, '1', { ...SPEC, for: '10m' });
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Version 2 was saved by Ada Admin/)).toBeTruthy();
    expect((title as HTMLInputElement).value).toBe(`${SPEC.title} mine`);
    await user.click(within(dialog).getByRole('button', { name: 'Save mine as version 3' }));
    await screen.findByText(/^v3 ·/);
    expect((await api.getAlertRule(r.uid)).spec.title).toBe(`${SPEC.title} mine`);
  });
});

describe('errors (#528 §4.4)', () => {
  it('refuses client errors without a request and focuses their fields', async () => {
    const api = new StubApi();
    const create = vi.spyOn(api, 'createAlertRule');
    const { user } = open(NEW, api);
    await typeAc1(user);
    const interval = await field('Interval');
    await user.clear(interval);
    await user.type(interval, '10s');
    await user.click(screen.getByRole('button', { name: 'Add label' }));
    await user.type(await field('Label name 1'), '9x');
    await user.type(await field('Label value 1'), 'v');
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    const summary = await screen.findByRole('alert', { name: /problem/ });
    expect(document.activeElement).toBe(summary);
    expect(create).not.toHaveBeenCalled();
    const go = within(summary).getByRole('button', { name: /^Interval/ });
    go.focus();
    await user.keyboard('{Enter}');
    expect(document.activeElement).toBe(interval);
    within(summary)
      .getByRole('button', { name: /^Label name 1/ })
      .click();
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Label name 1' }));
    });

    // A blank threshold and a repeated label: client checks before the spec.
    await user.clear(interval);
    await user.type(interval, '1m');
    await user.clear(await field('Threshold value'));
    await user.clear(await field('Label name 1'));
    await user.type(await field('Label name 1'), 'team');
    await user.click(screen.getByRole('button', { name: 'Add label' }));
    await user.type(await field('Label name 2'), 'team');
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    const again = await screen.findByRole('alert', { name: /2 problems/ });
    expect(within(again).getByRole('button', { name: /^Threshold value/ })).toBeTruthy();
    expect(within(again).getByRole('button', { name: /^Label name 2/ })).toBeTruthy();
    expect(create).not.toHaveBeenCalled();
  });

  it('targets server errors: tenant chip, Boards row, plain text', async () => {
    const api = new StubApi();
    const r = await api.createAlertRule({
      ...SPEC,
      links: [
        {
          board: 'checkout',
          panel: 'p-1',
          refs: ['C'],
          origin: false,
          source: { boardVersion: 1, queryHash: `sha256:${'0'.repeat(64)}` },
        },
      ],
    });
    vi.spyOn(api, 'saveAlertRule').mockRejectedValue(
      new ApiError('invalid', 'invalid alert rule', {
        fields: [
          { pointer: '/tenant', messageKey: 'rule.tenant.unknown' },
          { pointer: '/links/0/refs/0', messageKey: 'rule.links.ref.unknown' },
          { pointer: '/vars', messageKey: 'rule.vars.count' },
        ],
      }),
    );
    const { user } = open(`/t/demo/alerts/rules/${r.uid}`, api);
    const title = await field('Title');
    await waitFor(() => {
      expect((title as HTMLInputElement).value).toBe(SPEC.title);
    });
    await user.type(title, '!');
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    const summary = await screen.findByRole('alert', { name: /3 problems/ });
    await user.click(within(summary).getByRole('button', { name: /^Tenant/ }));
    expect(document.activeElement?.closest('[data-tenant-chip]')).not.toBeNull();
    await user.click(within(summary).getByRole('button', { name: /^Board link 1/ }));
    expect(document.activeElement?.closest('[data-link-row="0"]')).not.toBeNull();
    expect(within(summary).queryByRole('button', { name: /variables/i })).toBeNull();
    expect(within(summary).getByText(/variables/i)).toBeTruthy();
  });
});

describe('uncertain create (#528 §4.3)', () => {
  it('keeps the draft after a lost answer and never retries', async () => {
    const api = new StubApi();
    const real = api.createAlertRule.bind(api);
    const create = vi.spyOn(api, 'createAlertRule').mockImplementation(async (s) => {
      await real(s);
      throw new ApiError('network', 'the BFF could not be reached');
    });
    const { user } = open(NEW, api);
    await typeAc1(user);
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    expect(await screen.findByText(/The rule may have been created/)).toBeTruthy();
    expect(((await field('Title')) as HTMLInputElement).value).toBe('Checkout 5xx ratio');
    expect(create).toHaveBeenCalledTimes(1);
    // Neither Save nor Mod+S posts again while the outcome is unknown (review r1 #1).
    const saveButton = screen.getByRole('button', { name: /^Save rule/ });
    expect(
      saveButton.hasAttribute('disabled') || saveButton.getAttribute('aria-disabled') === 'true',
    ).toBe(true);
    await user.click(saveButton);
    await user.keyboard('{Control>}s{/Control}');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(create).toHaveBeenCalledTimes(1);
    // Create anyway checks the draft first: a cleared threshold posts nothing.
    await user.clear(await field('Threshold value'));
    await user.click(screen.getByRole('button', { name: 'Create anyway' }));
    expect(await screen.findByRole('alert', { name: /problem/ })).toBeTruthy();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('forgets the last run of a removed query (review r1 #4)', async () => {
    const api = new StubApi();
    const preview = vi.spyOn(api, 'backtestChunk');
    const { user } = open(NEW, api);
    await user.type(await field('Owner team'), 'payments');
    await paste(user, await field('Query A'), A);
    await user.click(screen.getByRole('button', { name: 'Add query' }));
    await paste(user, await field('Query B'), B);
    await user.click(await field('Title'));
    await waitFor(() => {
      expect(preview.mock.calls.some((c) => c[0].draft.queries.some((q) => q.text === B))).toBe(
        true,
      );
    });
    await user.click(screen.getByRole('button', { name: 'Remove B' }));
    await user.click(screen.getByRole('button', { name: 'Add query' }));
    expect(((await field('Query B')) as HTMLTextAreaElement).value).toBe('');
    const calls = preview.mock.calls.length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    // The blank B has run nothing: no backtest of the removed B's text, and nothing drawn.
    expect(
      preview.mock.calls.slice(calls).some((c) => c[0].draft.queries.some((q) => q.ref === 'B')),
    ).toBe(false);
    expect(screen.getByText('Run the queries to see the backtest')).toBeTruthy();
  });

  it('a create that answers after the author left does not take them back (review r5 R5-1)', async () => {
    const api = new StubApi();
    const real = api.createAlertRule.bind(api);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const create = vi.spyOn(api, 'createAlertRule').mockImplementation(async (s) => {
      await gate;
      return real(s);
    });
    const { user, router, queryClient } = open(NEW, api);
    await typeAc1(user);
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    await user.click(screen.getByRole('link', { name: 'Cancel' }));
    const dialog = await screen.findByRole('dialog', { name: 'Discard unsaved changes?' });
    await user.click(within(dialog).getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/alerts/rules');
    });
    release();
    const r = (await create.mock.results[0]?.value) as AlertRule;
    await act(async () => {
      await new Promise((res) => setTimeout(res, 100));
    });
    expect(router.state.location.pathname).toBe('/t/demo/alerts/rules');
    // The committed rule is still cached.
    expect(queryClient.getQueryData(['alertRule', r.uid])).toBeTruthy();
  });

  /** A saved rule open in the editor, its DELETE held until `release`. */
  async function heldDelete() {
    const api = new StubApi();
    const saved = await api.createAlertRule(SPEC);
    const real = api.deleteAlertRule.bind(api);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const del = vi.spyOn(api, 'deleteAlertRule').mockImplementation(async (...args) => {
      await gate;
      return real(...args);
    });
    const t = open(`/t/demo/alerts/rules/${saved.uid}`, api);
    expect(await screen.findByDisplayValue(SPEC.title)).toBeTruthy();
    await t.user.click(await screen.findByRole('button', { name: 'Rule actions' }));
    await t.user.click(await screen.findByRole('menuitem', { name: 'Delete rule…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete this rule?' });
    await t.user.click(await within(dialog).findByRole('button', { name: 'Delete rule' }));
    await waitFor(() => {
      expect(del).toHaveBeenCalledTimes(1);
    });
    await t.user.click(await within(dialog).findByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Delete this rule?' })).toBeNull();
    });
    return { ...t, saved, release };
  }

  it('a delete that answers after the author left does not take them back (review r6 R6-1)', async () => {
    const { user, router, queryClient, saved, release } = await heldDelete();
    await user.click(await screen.findByRole('link', { name: 'Boards' }));
    // The editor is gone and Boards is the page before the DELETE answers.
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/boards');
      expect(router.state.navigation.state).toBe('idle');
    });
    await waitFor(() => {
      expect(screen.queryByDisplayValue(SPEC.title)).toBeNull();
    });
    release();
    await waitFor(() => {
      expect(queryClient.getQueryData(['alertRule', saved.uid])).toBeUndefined();
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 100));
    });
    expect(router.state.location.pathname).toBe('/t/demo/boards');
  });

  it('a delete that answers the moment Boards starts loading leaves the author on Boards (review r8 R6-1)', async () => {
    const realBoards = routeModules.boards;
    let openBoards: () => void = () => undefined;
    const boardsGate = new Promise<void>((res) => {
      openBoards = res;
    });
    vi.spyOn(routeModules, 'boards').mockImplementation(async () => {
      await boardsGate;
      return realBoards();
    });
    const { user, router, queryClient, saved, release } = await heldDelete();
    // The DELETE answers in the same tick the router reports Boards pending, before any render.
    let releasedWhile = '';
    const stop = router.subscribe((state) => {
      if (
        state.navigation.state !== 'idle' &&
        state.navigation.location.pathname === '/t/demo/boards'
      ) {
        releasedWhile = state.navigation.state;
        release();
      }
    });
    await user.click(await screen.findByRole('link', { name: 'Boards' }));
    stop();
    expect(releasedWhile).toBe('loading');
    await waitFor(() => {
      expect(queryClient.getQueryData(['alertRule', saved.uid])).toBeUndefined();
    });
    openBoards();
    await waitFor(() => {
      expect(router.state.navigation.state).toBe('idle');
    });
    await act(async () => {
      await new Promise((res) => setTimeout(res, 100));
    });
    expect(router.state.location.pathname).toBe('/t/demo/boards');
  });

  it('no search while Create anyway is in flight (review r4 R4-1)', async () => {
    const api = new StubApi();
    const real = api.createAlertRule.bind(api);
    let n = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const create = vi.spyOn(api, 'createAlertRule').mockImplementation(async (s) => {
      n += 1;
      if (n > 1) {
        await gate;
        await real(s);
      }
      throw new ApiError('network', 'the BFF could not be reached');
    });
    const { user } = open(NEW, api);
    await typeAc1(user);
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await user.click(await screen.findByRole('button', { name: 'Create anyway' }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(2);
    });
    const disabled = (name: string) => {
      const b = screen.getByRole('button', { name });
      return b.hasAttribute('disabled') || b.getAttribute('aria-disabled') === 'true';
    };
    await waitFor(() => {
      expect(disabled('Check Rules list')).toBe(true);
    });
    expect(disabled('Create anyway')).toBe(true);
    release();
    await waitFor(() => {
      expect(disabled('Check Rules list')).toBe(false);
    });
    // The first search after the lost answer finds the rule the retry committed.
    await user.click(screen.getByRole('button', { name: 'Check Rules list' }));
    expect(await screen.findByRole('link', { name: 'Open Checkout 5xx ratio' })).toBeTruthy();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('locks the title while the outcome is unknown (review r4 R4-2)', async () => {
    const api = new StubApi();
    const real = api.createAlertRule.bind(api);
    let n = 0;
    const create = vi.spyOn(api, 'createAlertRule').mockImplementation(async (s) => {
      n += 1;
      if (n > 1) await real(s);
      throw new ApiError('network', 'the BFF could not be reached');
    });
    const { user } = open(NEW, api);
    await typeAc1(user);
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await screen.findByText(/The rule may have been created/);
    const title = (await field('Title')) as HTMLInputElement;
    expect(title.readOnly).toBe(true);
    expect(
      screen.getByText('The title is locked until we know whether the rule was created'),
    ).toBeTruthy();
    await user.type(title, ' renamed');
    expect(title.value).toBe('Checkout 5xx ratio');
    await user.click(screen.getByRole('button', { name: 'Create anyway' }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(2);
    });
    expect(create.mock.calls[1]?.[0].title).toBe('Checkout 5xx ratio');
    await user.click(await screen.findByRole('button', { name: 'Check Rules list' }));
    expect(await screen.findByRole('link', { name: 'Open Checkout 5xx ratio' })).toBeTruthy();
  });

  it('a new attempt drops the last search answer (review r3 R3-1)', async () => {
    const api = new StubApi();
    const real = api.createAlertRule.bind(api);
    let n = 0;
    const create = vi.spyOn(api, 'createAlertRule').mockImplementation(async (s) => {
      n += 1;
      // The first attempt never reaches the store; the retry commits and loses its answer.
      if (n > 1) await real(s);
      throw new ApiError('network', 'the BFF could not be reached');
    });
    const { user } = open(NEW, api);
    await typeAc1(user);
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await user.click(await screen.findByRole('button', { name: 'Check Rules list' }));
    expect(
      await screen.findByText('No rule with this title was created in the last minute'),
    ).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Create anyway' }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(
        screen.queryByText('No rule with this title was created in the last minute'),
      ).toBeNull();
    });
    expect(screen.getByText(/The rule may have been created/)).toBeTruthy();
    await user.click(await screen.findByRole('button', { name: 'Check Rules list' }));
    expect(await screen.findByRole('link', { name: 'Open Checkout 5xx ratio' })).toBeTruthy();
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('keeps the first unknown attempt after a refused Create anyway (review r2 R1-1)', async () => {
    const api = new StubApi();
    const real = api.createAlertRule.bind(api);
    let n = 0;
    const create = vi.spyOn(api, 'createAlertRule').mockImplementation(async (s) => {
      n += 1;
      if (n === 1) {
        await real(s);
        throw new ApiError('network', 'the BFF could not be reached');
      }
      throw new ApiError('busy', 'too many requests', { detail: { hint: { retryAfter: '5' } } });
    });
    const { user } = open(NEW, api);
    await typeAc1(user);
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await user.click(await screen.findByRole('button', { name: 'Create anyway' }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByText(/The rule may have been created/)).toBeTruthy();
    const saveButton = screen.getByRole('button', { name: /^Save rule/ });
    await waitFor(() => {
      expect(
        saveButton.hasAttribute('disabled') || saveButton.getAttribute('aria-disabled') === 'true',
      ).toBe(true);
    });
    await user.click(saveButton);
    await user.keyboard('{Control>}s{/Control}');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it('finds the rule by its title across pages; only Create anyway posts again', async () => {
    const api = new StubApi();
    const real = api.createAlertRule.bind(api);
    const title = '😀'.repeat(101);
    const prefix = Array.from(title).slice(0, 100).join('');
    const create = vi.spyOn(api, 'createAlertRule').mockImplementation(async (s) => {
      await real(s);
      // Sixty more rules whose titles share the prefix are saved after it (newest first).
      for (let i = 0; i < 60; i++) await real({ ...s, title: `${prefix} ${String(i)}` });
      throw new ApiError('unavailable', 'configuration store unavailable');
    });
    const list = vi.spyOn(api, 'listAlertRules');
    const { user } = open(NEW, api);
    await typeAc1(user);
    const t = await field('Title');
    await user.clear(t);
    await user.type(t, title);
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await user.click(await screen.findByRole('button', { name: 'Check Rules list' }));
    const found = await screen.findByRole('link', { name: /^Open/ });
    expect(found.getAttribute('href')).toMatch(/\/alerts\/rules\/r-1/);
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(list.mock.calls[0]?.[0].q).toBe(prefix);
    expect(list.mock.calls[1]?.[0].cursor).toBeTruthy();
    expect(create).toHaveBeenCalledTimes(1);
    create.mockImplementation(real);
    await user.click(screen.getByRole('button', { name: 'Create anyway' }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(2);
    });
  });

  it('sends one Idempotency-Key per draft: Create anyway replays the lost create (#629)', async () => {
    const api = new StubApi();
    const real = api.createAlertRule.bind(api);
    let n = 0;
    const create = vi.spyOn(api, 'createAlertRule').mockImplementation(async (s, key) => {
      n += 1;
      const r = await real(s, key);
      if (n === 1) throw new ApiError('network', 'the BFF could not be reached');
      return r;
    });
    const { user, router } = open(NEW, api);
    await typeAc1(user);
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await user.click(await screen.findByRole('button', { name: 'Create anyway' }));
    await waitFor(() => {
      expect(locationOf(router)).toMatch(/^\/t\/demo\/alerts\/rules\/r-1/);
    });
    const keys = create.mock.calls.map((c) => c[1]);
    expect(keys).toHaveLength(2);
    expect(typeof keys[0]).toBe('string');
    expect(keys[0]?.length).toBeGreaterThan(0);
    expect(keys[1]).toBe(keys[0]);
    expect((await api.listAlertRules({})).items).toHaveLength(1);
  });

  it('a key sent with other content: says so, and the next Create anyway is a new create (#629)', async () => {
    const api = new StubApi();
    const real = api.createAlertRule.bind(api);
    let n = 0;
    const create = vi.spyOn(api, 'createAlertRule').mockImplementation(async (s, key) => {
      n += 1;
      const r = await real(s, key);
      if (n === 1) throw new ApiError('network', 'the BFF could not be reached');
      return r;
    });
    const { user, router } = open(NEW, api);
    await typeAc1(user);
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await screen.findByRole('button', { name: 'Create anyway' });
    // The draft changes after the lost create: the same key now carries other content.
    await user.clear(await field('Threshold value'));
    await user.type(await field('Threshold value'), '0.05');
    await user.click(screen.getByRole('button', { name: 'Create anyway' }));
    expect(await screen.findByText(/sent before with other content/)).toBeTruthy();
    expect(screen.getByText(/The rule may have been created/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Create anyway' }));
    await waitFor(() => {
      expect(locationOf(router)).toMatch(/^\/t\/demo\/alerts\/rules\/r-2/);
    });
    const keys = create.mock.calls.map((c) => c[1]);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect((await api.listAlertRules({})).items).toHaveLength(2);
  });

  it('a replay opens the rule as it is now, or its not-found once deleted (#629)', async () => {
    for (const after of ['edited', 'deleted'] as const) {
      cleanup();
      const api = new StubApi();
      const real = api.createAlertRule.bind(api);
      let n = 0;
      vi.spyOn(api, 'createAlertRule').mockImplementation(async (s, key) => {
        n += 1;
        const r = await real(s, key);
        if (n === 1) {
          // The lost answer; then someone else edits or deletes the rule.
          if (after === 'edited') await api.saveAlertRule(r.uid, r.etag, { ...s, for: '10m' });
          else await api.deleteAlertRule(r.uid, r.etag);
          throw new ApiError('network', 'the BFF could not be reached');
        }
        expect(r.replayed).toBe(true);
        expect(r.version).toBe(1);
        return r;
      });
      const { user, router } = open(NEW, api);
      await typeAc1(user);
      await user.click(screen.getByRole('button', { name: /^Save rule/ }));
      await user.click(await screen.findByRole('button', { name: 'Create anyway' }));
      await waitFor(() => {
        expect(locationOf(router)).toMatch(/^\/t\/demo\/alerts\/rules\/r-1/);
      });
      if (after === 'edited') expect(await screen.findByText(/^v2 ·/)).toBeTruthy();
      else expect(await screen.findByText('This alert rule can’t be opened')).toBeTruthy();
    }
  });
});

describe('managed rules (#672 §4.3, ALR-103, T11-019)', () => {
  /** A rule linked to a stub board's p-1 whose query then changed (drifted). */
  async function driftedRule(api: StubApi): Promise<AlertRule> {
    const boardSpec = (text: string) => ({
      title: 'Checkout',
      panels: [panel('p-1', 'Rate', text, 'line')],
      sections: [],
    });
    const b = await api.createBoard('demo', boardSpec('rate(x[5m])'));
    const q = { ref: 'A', lang: 'promql', text: 'rate(x[5m])' } as const;
    const r = await api.createAlertRule({
      ...SPEC,
      queries: [q],
      condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
      links: [
        {
          board: b.uid,
          panel: 'p-1',
          refs: ['A'],
          origin: true,
          source: { boardVersion: b.version, queryHash: queryHash([q], ['A']) },
        },
      ],
    });
    await api.saveBoard('demo', b.uid, b.etag, boardSpec('rate(x[1m])'));
    return api.getAlertRule(r.uid);
  }

  /** The editor of `head` as the server reads it with `managedBy`. */
  async function openManaged(managedBy: string) {
    const api = new StubApi();
    const head = await driftedRule(api);
    const get = api.getAlertRule.bind(api);
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (uid, signal) => ({
      ...(await get(uid, signal)),
      managedBy,
    }));
    const opened = open(`/t/demo/alerts/rules/${head.uid}?from=now-1h&to=now&refresh=off`, api);
    await screen.findByRole('textbox', { name: 'Title' });
    return opened;
  }

  it('Managed editor is locked', async () => {
    const { user } = await openManaged('git:ops');
    const banner = await waitFor(() => {
      const b = document.querySelector<HTMLElement>('[data-managed-badge]');
      expect(b).not.toBeNull();
      return b as HTMLElement;
    });
    expect(banner).toHaveTextContent('Managed by Git · Propose change');
    const propose = within(banner).getByRole('button', { name: 'Propose change' });
    expect(propose).toHaveAttribute('aria-disabled', 'true');
    expect(propose).toHaveAccessibleDescription('Propose change arrives with Git sync');
    expect(banner.closest('[inert]')).toBeNull();
    const disabled = (el: HTMLElement): boolean =>
      el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';
    expect(disabled(screen.getByRole('button', { name: /^Save rule/ }))).toBe(true);
    expect(disabled(screen.getByRole('button', { name: 'Pin to a board…' }))).toBe(true);
    expect(disabled(screen.getByRole('button', { name: /^Detach Checkout/ }))).toBe(true);
    expect(disabled(screen.getByRole('button', { name: /^Re-sync…/ }))).toBe(true);
    expect(disabled(screen.getByRole('button', { name: /^Compare/ }))).toBe(false);
    expect(document.querySelector('[data-managed][inert]')).not.toBeNull();
    expect(screen.getByRole('textbox', { name: 'Title' }).closest('[inert]')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Rule actions' }));
    const del = await screen.findByRole('menuitem', { name: 'Delete rule…' });
    expect(del).toHaveAttribute('aria-disabled', 'true');
  });

  it('Terraform has no Propose change', async () => {
    await openManaged('terraform');
    const banner = await waitFor(() => {
      const b = document.querySelector<HTMLElement>('[data-managed-badge]');
      expect(b).not.toBeNull();
      return b as HTMLElement;
    });
    expect(banner).toHaveTextContent('Managed by Terraform');
    expect(screen.queryByRole('button', { name: 'Propose change' })).toBeNull();
  });

  it('Managed 409 locks the editor', async () => {
    const api = new StubApi();
    const r = await api.createAlertRule(SPEC);
    const get = api.getAlertRule.bind(api);
    let reads = 0;
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (uid, signal) => {
      reads += 1;
      const rule = await get(uid, signal);
      return reads === 1 ? rule : { ...rule, managedBy: 'git:ops' };
    });
    vi.spyOn(api, 'saveAlertRule').mockRejectedValue(new RuleManagedError());
    const { user } = open(`/t/demo/alerts/rules/${r.uid}?from=now-1h&to=now&refresh=off`, api);
    const title = await screen.findByRole('textbox', { name: 'Title' });
    expect(document.querySelector('[data-managed-badge]')).toBeNull();
    await user.type(title, '!');
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    const summary = await waitFor(() => {
      const s = document.querySelector<HTMLElement>('[data-error-summary]');
      expect(s).not.toBeNull();
      return s as HTMLElement;
    });
    await waitFor(() => {
      expect(summary).toHaveTextContent('Managed by Git');
    });
    await waitFor(() => {
      expect(document.querySelector('[data-managed-badge]')).toHaveTextContent(
        'Managed by Git · Propose change',
      );
    });
  });

  /** The editor of a rule whose save is refused as managed; reads after the first answer `later`. */
  async function refusedManaged(later: () => Promise<AlertRule>) {
    const api = new StubApi();
    const r = await api.createAlertRule(SPEC);
    const get = api.getAlertRule.bind(api);
    let reads = 0;
    vi.spyOn(api, 'getAlertRule').mockImplementation((uid, signal) => {
      reads += 1;
      return reads === 1 ? get(uid, signal) : later();
    });
    vi.spyOn(api, 'saveAlertRule').mockRejectedValue(new RuleManagedError());
    const opened = open(`/t/demo/alerts/rules/${r.uid}?from=now-1h&to=now&refresh=off`, api);
    const title = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Title' });
    await opened.user.type(title, '!');
    await opened.user.click(screen.getByRole('button', { name: /^Save rule/ }));
    return { ...opened, reads: () => reads };
  }

  it('a managed 409 locks the editor at once (review r1 #1)', async () => {
    // The read after the refusal never answers: the lock comes from the refusal itself.
    const { reads } = await refusedManaged(() => new Promise<AlertRule>(() => undefined));
    await waitFor(() => {
      expect(document.querySelector('[data-managed-badge]')).toHaveTextContent(
        'Managed by its source',
      );
    });
    const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Title' });
    expect(title.closest('[inert]')).not.toBeNull();
    expect(title.value).toBe(`${SPEC.title}!`);
    expect(screen.getByRole('button', { name: /^Save rule/ })).toBeDisabled();
    expect(document.querySelector('[data-error-summary]')).toHaveTextContent(
      'Managed by its source',
    );
    expect(reads()).toBeGreaterThan(1);
  });

  it('a failed read after a managed 409 keeps the editor, the draft and the lock (review r1 #1)', async () => {
    await refusedManaged(() => Promise.reject(new ApiError('unavailable', 'down')));
    expect(
      await screen.findByText('The rule could not be read again; your changes are kept.'),
    ).toBeInTheDocument();
    const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Title' });
    expect(title.value).toBe(`${SPEC.title}!`);
    expect(title.closest('[inert]')).not.toBeNull();
    expect(document.querySelector('[data-managed-badge]')).toHaveTextContent(
      'Managed by its source',
    );
    expect(screen.queryByText('The rule could not be read')).toBeNull();
    expect(screen.getByRole('button', { name: /^Save rule/ })).toBeDisabled();
  });
});
