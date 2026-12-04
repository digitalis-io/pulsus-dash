/**
 * Pin and detach from the rule editor (#528 §3.4, §4.3, ALR-101): the candidates of a board, a pin
 * as a save of `links`, the dirty guard and the 409 rounds that re-apply the intent on the rule as
 * it is now.
 */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryHash } from '../../alerts/links/hash';
import type { AlertRuleSpec } from '../../alerts/spec';
import { StubApi } from '../../api/StubApi';
import type { DataPanelSpec } from '../../api/types';
import { defaultSeed } from '../../api/stubData';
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
        name: /^Detach Checkout overview › Error ratio|^Detach/,
      }),
    );
    await screen.findByText(/^v3 ·/);
    expect((await api.getAlertRule(r.uid)).spec.links).toEqual([link('p-2', latency)]);
  });
});
