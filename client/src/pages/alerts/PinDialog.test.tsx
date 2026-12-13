/**
 * Pin and detach from the rule editor (#528 §3.4, §4.3, ALR-101): the candidates of a board, a pin
 * as a save of `links`, the dirty guard and the 409 rounds that re-apply the intent on the rule as
 * it is now.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryHash } from '../../alerts/links/hash';
import type { AlertRuleSpec } from '../../alerts/spec';
import { StubApi } from '../../api/StubApi';
import { RuleConflictError, type DataPanelSpec } from '../../api/types';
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
    const save = vi.spyOn(api, 'saveAlertRule');
    const dialog = await pickBoard(user);
    await user.click(await within(dialog).findByRole('radio', { name: /Error ratio/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Pin' }));
    await screen.findByText(/^v3 ·/);
    expect(save.mock.calls.map((c) => c[1])).toEqual(['1', '2']);
    expect(save.mock.calls[1]?.[2]).toEqual({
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
    const real = api.saveAlertRule.bind(api);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    vi.spyOn(api, 'saveAlertRule').mockImplementation(async (...args) => {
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
    const save = vi.spyOn(api, 'saveAlertRule').mockImplementation(async () => {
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
    expect(save).toHaveBeenCalledTimes(4);
  });

  it('says the chart is gone when it left the board (review r1 #8)', async () => {
    const api = stub();
    const r = await api.createAlertRule(SPEC);
    const realBoard = api.getBoard.bind(api);
    const { user } = open(api, r.uid);
    await loaded();
    const dialog = await pickBoard(user);
    await user.click(await within(dialog).findByRole('radio', { name: /Error ratio/ }));
    // The board saved elsewhere without the chart before Pin reads it again.
    vi.spyOn(api, 'getBoard').mockImplementation(async (...args) => {
      const b = await realBoard(...args);
      return { ...b, spec: { ...b.spec, panels: b.spec.panels.filter((x) => x.id !== 'p-1') } };
    });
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
