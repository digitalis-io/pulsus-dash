/**
 * Pin and detach from the rule editor (#528 §3.4, §4.3, #627 §4.3; ALR-101): the candidates of a
 * board and the new chart, a pin through the pin route and a detach as a save of `links`, the dirty
 * guard and the 409 rounds that retry on the rule as it is now, the route's refusals and a pin
 * whose answer was lost.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryHash } from '../../alerts/links/hash';
import type { AlertRuleSpec } from '../../alerts/spec';
import { StubApi } from '../../api/StubApi';
import { ApiError, RuleConflictError, type DataPanelSpec } from '../../api/types';
import { defaultSeed } from '../../api/stubData';
import { ApiContext } from '../../app/providers';
import { PinDialog } from './PinDialog';
import { engineWrapper, stubBoard } from '../../test/boardTestKit';
import { fakeEngine } from '../../test/fakeEngine';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { renderApp } from '../../test/renderApp';
import { seedWith } from '../../test/seeds';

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

const A = 'sum(rate(http_requests_total{code=~"5.."}[5m]))';
const B = 'sum(rate(http_requests_total[5m]))';
const grid = { x: 0, y: 0, w: 6, h: 8 };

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

const ratio: DataPanelSpec = {
  id: 'p-1',
  title: 'Error ratio',
  grid,
  queries: [
    { ref: 'A', lang: 'promql', text: A },
    { ref: 'B', lang: 'promql', text: B },
    { ref: 'C', lang: 'expression', text: 'A / B' },
  ],
  vis: { kind: 'line' },
};
const latency: DataPanelSpec = {
  ...ratio,
  id: 'p-2',
  title: 'p99 latency',
  queries: [
    {
      ref: 'A',
      lang: 'promql',
      text: 'histogram_quantile(0.99, sum by (le) (rate(x_bucket[5m])))',
    },
    { ref: 'B', lang: 'promql', text: B },
    { ref: 'C', lang: 'expression', text: 'A / B' },
  ],
};
const lines: DataPanelSpec = {
  id: 'p-3',
  title: 'Log lines',
  grid,
  query: { lang: 'logql', text: '{app="checkout"}' },
  vis: { kind: 'logs' },
};

function stub(): StubApi {
  const board = stubBoard('checkout', {
    title: 'Checkout overview',
    panels: [ratio, latency, lines],
    sections: [],
  });
  return new StubApi(seedWith({ boards: [...defaultSeed.boards, board] }));
}

function open(api: StubApi, uid: string) {
  return renderApp(`/t/demo/alerts/rules/${uid}`, { api, wrapper: engineWrapper(fakeEngine()) });
}

async function loaded(title = SPEC.title) {
  const t = await screen.findByRole('textbox', { name: 'Title' });
  await waitFor(() => {
    expect((t as HTMLInputElement).value).toBe(title);
  });
  return t;
}

async function pickBoard(user: ReturnType<typeof open>['user']) {
  await user.click(screen.getByRole('button', { name: 'Pin to a board…' }));
  const dialog = await screen.findByRole('dialog', { name: 'Pin to a board' });
  await user.click(within(dialog).getByRole('button', { name: /Board/ }));
  await user.click(await screen.findByRole('option', { name: 'Checkout overview' }));
  return dialog;
}

describe('pin and detach (#528, ALR-101)', () => {
  it('lists the candidates, pins and guards a dirty draft', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const { user } = open(api, r.uid);
    await loaded();
    const dialog = await pickBoard(user);
    const same = await within(dialog).findByRole('radio', { name: /Error ratio/ });
    expect(
      same.closest('label')?.textContent ?? within(dialog).getByText('Same query').textContent,
    ).toBeTruthy();
    expect(within(dialog).getByText('This chart shows a different query')).toBeTruthy();
    const other = within(dialog).getByRole('radio', { name: /Log lines/ });
    expect(other.hasAttribute('disabled')).toBe(true);
    expect(within(dialog).getByText('Other language')).toBeTruthy();
    await user.click(same);
    await user.click(within(dialog).getByRole('button', { name: 'Pin' }));
    await screen.findByText(/^v2 ·/);
    const head = await api.getAlertRule(r.uid);
    expect(head.spec.links).toEqual([
      {
        board: 'checkout',
        panel: 'p-1',
        refs: ['C'],
        origin: false,
        source: { boardVersion: 1, queryHash: queryHash(SPEC.queries, ['C']) },
      },
    ]);
    expect(head.spec.ownerTeam).toBe('payments');
    expect(
      await screen.findByText('Checkout overview › Error ratio', { exact: false }),
    ).toBeTruthy();

    await user.type(screen.getByRole('textbox', { name: 'Title' }), '!');
    const pin = screen.getByRole('button', { name: 'Pin to a board…' });
    expect(pin.hasAttribute('disabled') || pin.getAttribute('aria-disabled') === 'true').toBe(true);
    expect(screen.getByText('Save your changes first')).toBeTruthy();
  });

  it('a board in Personal is apart and can’t be chosen (#879)', async () => {
    const api = stub();
    await api.moveBoard('demo', 'checkout', 'personal');
    const r = await api.createAlertRule(SPEC);
    const { user } = open(api, r.uid);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Pin to a board…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Pin to a board' });
    await user.click(within(dialog).getByRole('button', { name: /Board/ }));
    const group = await screen.findByRole('group', { name: 'Personal' });
    expect(within(group).getByRole('option', { name: 'Checkout overview' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('re-applies a pin on the rule another user saved', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const { user } = open(api, r.uid);
    await loaded();
    const v2: AlertRuleSpec = {
      ...SPEC,
      queries: [{ ref: 'A', lang: 'promql', text: `${A} * 2` }, ...SPEC.queries.slice(1)],
      labels: { x: '1' },
    };
    await api.saveAlertRule(r.uid, '1', v2);
    const pin = vi.spyOn(api, 'pinAlertRuleLink');
    const dialog = await pickBoard(user);
    await user.click(await within(dialog).findByRole('radio', { name: /Error ratio/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Pin' }));
    await screen.findByText(/^v3 ·/);
    // The route answered 409 on version 1; the pin went again on version 2.
    expect(pin.mock.calls.map((c) => c[1])).toEqual(['1', '2']);
    expect(pin.mock.calls[1]?.[2]).toEqual({ board: 'checkout', panel: 'p-1', refs: ['C'] });
    expect((await api.getAlertRule(r.uid)).spec).toEqual({
      ...v2,
      links: [
        {
          board: 'checkout',
          panel: 'p-1',
          refs: ['C'],
          origin: false,
          source: { boardVersion: 1, queryHash: queryHash(ratio.queries ?? [], ['C']) },
        },
      ],
    });
    const a = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Query A' });
    expect(a.value).toBe(`${A} * 2`);
  });

  it('a detach keeps a pin another user added', async () => {
    const api = stub();
    const link = (panel: string, text: DataPanelSpec) => ({
      board: 'checkout',
      panel,
      refs: ['C'],
      origin: false,
      source: { boardVersion: 1, queryHash: queryHash(text.queries ?? [], ['C']) },
    });
    const r = await api.createAlertRule({ ...SPEC, links: [link('p-1', ratio)] });
    const { user } = open(api, r.uid);
    await loaded();
    await api.saveAlertRule(r.uid, '1', {
      ...SPEC,
      links: [link('p-1', ratio), link('p-2', latency)],
    });
    await user.click(
      await screen.findByRole('button', {
        name: 'Detach Checkout overview › Error ratio',
      }),
    );
    await screen.findByText(/^v3 ·/);
    expect((await api.getAlertRule(r.uid)).spec.links).toEqual([link('p-2', latency)]);
  });

  const linkOf = (panel: string, p: DataPanelSpec) => ({
    board: 'checkout',
    panel,
    refs: ['C'],
    origin: false,
    source: { boardVersion: 1, queryHash: queryHash(p.queries ?? [], ['C']) },
  });

  it('detaches from every board in one save (review r1 #5)', async () => {
    const api = stub();
    const spec: AlertRuleSpec = {
      ...SPEC,
      labels: { team: 'payments' },
      links: [linkOf('p-1', ratio), linkOf('p-2', latency)],
    };
    const r = await api.createAlertRule(spec);
    const save = vi.spyOn(api, 'saveAlertRule');
    const { user } = open(api, r.uid);
    await loaded();
    await user.click(await screen.findByRole('button', { name: 'Detach all' }));
    await screen.findByText(/^v2 ·/);
    expect(save).toHaveBeenCalledTimes(1);
    const sent = save.mock.calls[0]?.[2];
    expect(sent).toEqual({ ...SPEC, labels: { team: 'payments' } });
    expect(sent).not.toHaveProperty('links');
  });

  it('refuses edits while a pin is in flight and keeps the ones after it (review r1 #3)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const real = api.pinAlertRuleLink.bind(api);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    vi.spyOn(api, 'pinAlertRuleLink').mockImplementation(async (...args) => {
      await gate;
      return real(...args);
    });
    const { user } = open(api, r.uid);
    const title = await loaded();
    const dialog = await pickBoard(user);
    await user.click(await within(dialog).findByRole('radio', { name: /Error ratio/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Pin' }));
    await waitFor(() => {
      expect(title.closest('[inert]')).not.toBeNull();
    });
    expect(screen.getByText(/cannot be edited until the save finishes/)).toBeTruthy();
    await user.type(title, ' lost');
    expect((title as HTMLInputElement).value).toBe(SPEC.title);
    release();
    await screen.findByText(/^v2 ·/);
    await waitFor(() => {
      expect(title.closest('[inert]')).toBeNull();
    });
    await user.type(title, ' kept');
    expect((title as HTMLInputElement).value).toBe(`${SPEC.title} kept`);
  });

  it('says so when every round met a newer version (review r1 #8)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const pin = vi.spyOn(api, 'pinAlertRuleLink').mockImplementation(async () => {
      throw new RuleConflictError(await api.getAlertRule(r.uid), null);
    });
    const { user } = open(api, r.uid);
    await loaded();
    const dialog = await pickBoard(user);
    await user.click(await within(dialog).findByRole('radio', { name: /Error ratio/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Pin' }));
    expect(
      await screen.findByText('The link change was not saved: the rule kept changing'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pin again' })).toBeTruthy();
    expect(pin).toHaveBeenCalledTimes(4);
  });

  it('says the chart is gone when it left the board (review r1 #8)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const { user } = open(api, r.uid);
    await loaded();
    const dialog = await pickBoard(user);
    await user.click(await within(dialog).findByRole('radio', { name: /Error ratio/ }));
    // The board saved elsewhere without the chart before Pin: the route refuses it.
    vi.spyOn(api, 'pinAlertRuleLink').mockRejectedValueOnce(
      new ApiError('invalid', 'invalid pin', {
        fields: [{ pointer: '/panel', messageKey: 'rule.pin.panel.unknown' }],
      }),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Pin' }));
    expect(await screen.findByText('the chart is no longer on the board')).toBeTruthy();
    expect((await api.getAlertRule(r.uid)).version).toBe(1);
  });

  it('searches the server for a board past the first 1 000 (review r1 #9)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const realList = api.listBoards.bind(api);
    const list = vi.spyOn(api, 'listBoards').mockImplementation(async (tenant, signal, f) => {
      const page = await realList(tenant, signal, f);
      // The first page stops before the checkout board; a search finds it.
      if (f?.q === undefined) {
        return { ...page, items: page.items.filter((b) => b.uid !== 'checkout'), truncated: true };
      }
      return page;
    });
    const { user } = open(api, r.uid);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Pin to a board…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Pin to a board' });
    await user.type(within(dialog).getByRole('searchbox', { name: 'Find a board' }), 'Checkout');
    await waitFor(() => {
      expect(list.mock.calls.some((c) => c[2]?.q === 'Checkout')).toBe(true);
    });
    await user.click(within(dialog).getByRole('button', { name: /Board/ }));
    await user.click(await screen.findByRole('option', { name: 'Checkout overview' }));
    expect(await within(dialog).findByRole('radio', { name: /Error ratio/ })).toBeTruthy();
  });
});

describe('pin dialog of a managed rule (#672 §4.3, ALR-103)', () => {
  it('Pin dialog shows managed', async () => {
    const api = stub();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <ApiContext.Provider value={api}>
        <QueryClientProvider client={qc}>
          <PinDialog
            tenant="demo"
            spec={SPEC}
            managedBy="git:ops"
            onCancel={() => undefined}
            onPin={() => undefined}
          />
        </QueryClientProvider>
      </ApiContext.Provider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Pin to a board' });
    const badge = dialog.querySelector<HTMLElement>('[data-managed-badge]');
    expect(badge).not.toBeNull();
    expect(badge).toHaveTextContent('Managed by Git · Propose change');
    const pin = within(dialog).getByRole('button', { name: 'Pin' });
    expect(pin.hasAttribute('disabled') || pin.getAttribute('aria-disabled') === 'true').toBe(true);
  });
});

describe('pin through the route (#627 §4.3; ALR-101)', () => {
  /** Opens the pin dialog on the checkout board and chooses `chart` (a radio's name). */
  async function choose(user: ReturnType<typeof open>['user'], chart: RegExp) {
    const dialog = await pickBoard(user);
    await user.click(await within(dialog).findByRole('radio', { name: chart }));
    await user.click(within(dialog).getByRole('button', { name: 'Pin' }));
  }

  it('pin uses the route', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const pin = vi.spyOn(api, 'pinAlertRuleLink');
    const save = vi.spyOn(api, 'saveAlertRule');
    const { user } = open(api, r.uid);
    await loaded();
    await choose(user, /Error ratio/);
    await screen.findByText(/^v2 ·/);
    expect(pin).toHaveBeenCalledTimes(1);
    expect(pin).toHaveBeenCalledWith(r.uid, '1', { board: 'checkout', panel: 'p-1', refs: ['C'] });
    expect(save).not.toHaveBeenCalled();
    cleanup();

    // A 409 once: the next round pins the rule as it is now.
    const api2 = stub();
    const r2 = await api2.createAlertRule(SPEC);
    await api2.saveAlertRule(r2.uid, '1', { ...SPEC, labels: { x: '1' } });
    const pin2 = vi.spyOn(api2, 'pinAlertRuleLink');
    const v2 = open(api2, r2.uid);
    await loaded();
    // The editor opened version 1 before the other save: its ETag is stale.
    const head = await api2.getAlertRule(r2.uid);
    pin2.mockRejectedValueOnce(new RuleConflictError(head, null));
    await choose(v2.user, /Error ratio/);
    await waitFor(() => {
      expect(pin2).toHaveBeenCalledTimes(2);
    });
    expect(pin2.mock.calls[1]?.[1]).toBe(head.etag);
    cleanup();

    // A refusal: what the route said.
    const api3 = stub();
    const r3 = await api3.createAlertRule(SPEC);
    vi.spyOn(api3, 'pinAlertRuleLink').mockRejectedValue(
      new ApiError('invalid', 'invalid pin', {
        fields: [{ pointer: '/panel', messageKey: 'rule.pin.lang.mismatch' }],
      }),
    );
    const v3 = open(api3, r3.uid);
    await loaded();
    await choose(v3.user, /Error ratio/);
    expect(await screen.findByText('the chart queries another language')).toBeTruthy();
  });

  it('pin to another query is drifted at once', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const { user } = open(api, r.uid);
    await loaded();
    await choose(user, /p99 latency/);
    await screen.findByText(/^v2 ·/);
    const row = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-link-row="0"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(row).toHaveTextContent('≠ This chart shows a different query');
  });

  it('pin as a new chart', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const pin = vi.spyOn(api, 'pinAlertRuleLink');
    const { user, queryClient } = open(api, r.uid);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await loaded();
    await choose(user, /New chart on this board/);
    await screen.findByText(/^v2 ·/);
    expect(pin).toHaveBeenCalledWith(r.uid, '1', { board: 'checkout', newPanel: true });
    expect(await screen.findByText('Pinned to Checkout overview as a new chart')).toBeTruthy();
    expect(
      invalidate.mock.calls.some(
        (c) => JSON.stringify(c[0]?.queryKey) === JSON.stringify(['board', 'demo', 'checkout']),
      ),
    ).toBe(true);
    await waitFor(() => {
      expect(document.querySelector('[data-link-row="0"]')).toHaveTextContent('In sync');
    });
    const board = await api.getBoard('demo', 'checkout');
    expect(board.version).toBe(2);
    cleanup();

    // A single query of ref B: a new chart could never be in sync.
    const api2 = stub();
    const onB: AlertRuleSpec = {
      ...SPEC,
      queries: [{ ref: 'B', lang: 'promql', text: B }],
      condition: { type: 'threshold', ref: 'B', op: 'above', value: 1 },
    };
    const r2 = await api2.createAlertRule(onB);
    const v2 = open(api2, r2.uid);
    await loaded();
    const dialog = await pickBoard(v2.user);
    const option = await within(dialog).findByRole('radio', { name: /New chart on this board/ });
    expect(option).toBeDisabled();
    expect(
      within(dialog).getByText('Needs the condition on query A or on an expression'),
    ).toBeTruthy();
  });

  /** A pin that is saved, then its answer lost (the network dropped after the commit). */
  function losePinAnswer(api: StubApi) {
    const real = api.pinAlertRuleLink.bind(api);
    return vi.spyOn(api, 'pinAlertRuleLink').mockImplementation(async (...args) => {
      await real(...args);
      throw new ApiError('network', 'the BFF could not be reached');
    });
  }

  const disabled = (el: HTMLElement): boolean =>
    el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true';

  it('pin outcome unknown', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const pin = losePinAnswer(api);
    const get = vi.spyOn(api, 'getAlertRule');
    const { user } = open(api, r.uid);
    await loaded();
    const reads = get.mock.calls.length;
    await choose(user, /Error ratio/);
    expect(
      await screen.findByText('The pin may not have been saved. The rule was read again'),
    ).toBeTruthy();
    await waitFor(() => {
      expect(get.mock.calls.length).toBe(reads + 1);
    });
    // The re-read is the head: the card shows the link the lost pin made.
    expect(await screen.findByText(/^v2 ·/)).toBeTruthy();
    expect(document.querySelector('[data-link-row="0"]')).not.toBeNull();
    expect(pin).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Pin again' })).toBeNull();
  });

  it('pin outcome unknown, the re-read fails: checking until a read again succeeds (review r1 #1)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const pin = losePinAnswer(api);
    const real = api.getAlertRule.bind(api);
    const { user } = open(api, r.uid);
    await loaded();
    // Every read fails until the author reads again.
    let failing = true;
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (...args) => {
      if (failing) throw new ApiError('network', 'the BFF could not be reached');
      return real(...args);
    });
    await choose(user, /Error ratio/);
    expect((await screen.findAllByText('Checking the pin…')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Read the rule again' })).toBeTruthy();
    // No second pin, and no detach, while the outcome is unresolved.
    expect(disabled(screen.getByRole('button', { name: 'Pin to a board…' }))).toBe(true);
    expect(screen.queryByRole('button', { name: 'Pin again' })).toBeNull();
    // A failed read again keeps it unresolved and never pins.
    await user.click(screen.getByRole('button', { name: 'Read the rule again' }));
    expect((await screen.findAllByText('Checking the pin…')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Read the rule again' })).toBeTruthy();
    failing = false;
    await user.click(screen.getByRole('button', { name: 'Read the rule again' }));
    await screen.findByText(/^v2 ·/);
    await waitFor(() => {
      expect(screen.queryAllByText('Checking the pin…')).toHaveLength(0);
    });
    expect(document.querySelector('[data-link-row="0"]')).not.toBeNull();
    expect(disabled(screen.getByRole('button', { name: 'Pin to a board…' }))).toBe(false);
    expect(pin).toHaveBeenCalledTimes(1);
  });

  it('pin outcome unknown, the re-read fails: a later refresh resolves it (review r1 #1)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const pin = losePinAnswer(api);
    const real = api.getAlertRule.bind(api);
    const { user, queryClient } = open(api, r.uid);
    await loaded();
    let failing = true;
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (...args) => {
      if (failing) throw new ApiError('network', 'the BFF could not be reached');
      return real(...args);
    });
    await choose(user, /Error ratio/);
    expect((await screen.findAllByText('Checking the pin…')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Read the rule again' })).toBeTruthy();
    expect(disabled(screen.getByRole('button', { name: 'Pin to a board…' }))).toBe(true);
    // Another read of the rule (a refetch of its query) answers: it becomes the head.
    failing = false;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['alertRule', r.uid] });
    });
    await screen.findByText(/^v2 ·/);
    await waitFor(() => {
      expect(screen.queryAllByText('Checking the pin…')).toHaveLength(0);
    });
    expect(document.querySelector('[data-link-row="0"]')).not.toBeNull();
    expect(pin).toHaveBeenCalledTimes(1);
  });

  /** A lost pin, its re-read failed, then a title edit while it is unresolved (review r2 #1). */
  async function unresolvedWithEdit(api: StubApi, uid: string) {
    const real = api.getAlertRule.bind(api);
    const opened = open(api, uid);
    const title = await loaded();
    const state = { failing: true };
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (...args) => {
      if (state.failing) throw new ApiError('network', 'the BFF could not be reached');
      return real(...args);
    });
    await choose(opened.user, /Error ratio/);
    await screen.findByRole('button', { name: 'Read the rule again' });
    await opened.user.type(title, ' edited');
    expect((title as HTMLInputElement).value).toBe(`${SPEC.title} edited`);
    return { ...opened, title, state };
  }

  /** The edit survived, the link is the head's, and Save sends both on the head's ETag. */
  async function editKept(
    api: StubApi,
    uid: string,
    title: HTMLElement,
    user: ReturnType<typeof open>['user'],
  ) {
    await screen.findByText(/^v2 ·/);
    await waitFor(() => {
      expect(screen.queryAllByText('Checking the pin…')).toHaveLength(0);
    });
    expect((title as HTMLInputElement).value).toBe(`${SPEC.title} edited`);
    expect(document.querySelector('[data-link-row="0"]')).not.toBeNull();
    expect(screen.getByText('Unsaved changes')).toBeTruthy();
    const save = vi.spyOn(api, 'saveAlertRule');
    await user.click(screen.getByRole('button', { name: /^Save rule/ }));
    await screen.findByText(/^v3 ·/);
    expect(save.mock.calls[0]?.[1]).toBe('2');
    const sent = save.mock.calls[0]?.[2];
    expect(sent?.title).toBe(`${SPEC.title} edited`);
    expect(sent?.links?.map((l) => l.panel)).toEqual(['p-1']);
    expect((await api.getAlertRule(uid)).spec.links).toHaveLength(1);
  }

  it('a dirty draft survives a Read the rule again that resolves the pin (review r2 #1)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const pin = losePinAnswer(api);
    const v = await unresolvedWithEdit(api, r.uid);
    v.state.failing = false;
    await v.user.click(screen.getByRole('button', { name: 'Read the rule again' }));
    await editKept(api, r.uid, v.title, v.user);
    expect(pin).toHaveBeenCalledTimes(1);
  });

  it('a dirty draft survives a refresh that resolves the pin (review r2 #1)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const pin = losePinAnswer(api);
    const v = await unresolvedWithEdit(api, r.uid);
    v.state.failing = false;
    await act(async () => {
      await v.queryClient.refetchQueries({ queryKey: ['alertRule', r.uid] });
    });
    await editKept(api, r.uid, v.title, v.user);
    expect(pin).toHaveBeenCalledTimes(1);
  });

  it('an edit made while Read the rule again is in flight survives it (review r3 #1)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const pin = losePinAnswer(api);
    const real = api.getAlertRule.bind(api);
    const { user } = open(api, r.uid);
    const title = await loaded();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let mode: 'fail' | 'gate' = 'fail';
    vi.spyOn(api, 'getAlertRule').mockImplementation(async (...args) => {
      if (mode === 'fail') throw new ApiError('network', 'the BFF could not be reached');
      await gate;
      return real(...args);
    });
    await choose(user, /Error ratio/);
    await screen.findByRole('button', { name: 'Read the rule again' });
    // The draft is clean when the read starts; the edit comes while it is pending.
    mode = 'gate';
    await user.click(screen.getByRole('button', { name: 'Read the rule again' }));
    await user.type(title, ' edited');
    release();
    await editKept(api, r.uid, title, user);
    expect(pin).toHaveBeenCalledTimes(1);
  });

  it('a concurrent edit by someone else is not overwritten: Save opens the conflict (review r3 #2)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    losePinAnswer(api);
    const v = await unresolvedWithEdit(api, r.uid);
    // After the lost pin (v2), another user changes the threshold (v3).
    const now = await api.getAlertRule(r.uid).catch(() => null);
    expect(now).toBeNull();
    v.state.failing = false;
    const theirs = await api.getAlertRule(r.uid);
    await api.saveAlertRule(r.uid, theirs.etag, {
      ...theirs.spec,
      condition: { type: 'threshold', ref: 'C', op: 'above', value: 0.05 },
    });
    await act(async () => {
      await v.queryClient.refetchQueries({ queryKey: ['alertRule', r.uid] });
    });
    await waitFor(() => {
      expect(screen.queryAllByText('Checking the pin…')).toHaveLength(0);
    });
    // The edit stays, and the Boards card shows the link the lost pin made.
    expect((v.title as HTMLInputElement).value).toBe(`${SPEC.title} edited`);
    expect(document.querySelector('[data-link-row="0"]')).not.toBeNull();
    const save = vi.spyOn(api, 'saveAlertRule');
    await v.user.click(screen.getByRole('button', { name: /^Save rule/ }));
    expect(await screen.findByRole('dialog', { name: 'This rule changed' })).toBeTruthy();
    expect(save.mock.calls[0]?.[1]).toBe('1');
    const head = await api.getAlertRule(r.uid);
    expect(head.version).toBe(3);
    expect(head.spec.condition).toMatchObject({ value: 0.05 });
    expect(head.spec.title).toBe(SPEC.title);
  });

  it('a new chart whose answer was lost refreshes the board (review r1 #2)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    losePinAnswer(api);
    const { user, queryClient } = open(api, r.uid);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await loaded();
    await choose(user, /New chart on this board/);
    expect(
      await screen.findByText('The pin may not have been saved. The rule was read again'),
    ).toBeTruthy();
    const keys = invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
    expect(keys).toContain(JSON.stringify(['board', 'demo', 'checkout']));
    expect(keys).toContain(JSON.stringify(['boards']));
  });
});
