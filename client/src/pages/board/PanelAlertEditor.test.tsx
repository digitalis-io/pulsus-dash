/**
 * The panel's alert window (#527 §4.2; ALR-010, ALR-095): the drawer seeded from a board inspect,
 * a lost create held and retried with the same key, the unresolved paths, and an edit with Esc and
 * its 409s.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { StubApi } from '../../api/StubApi';
import { ApiError, ForbiddenError, RuleManagedError, type DataPanelSpec } from '../../api/types';
import type { AuthoringRequest } from '../../alerts/authoring';
import type { PanelSource } from '../../alerts/fromPanel';
import { seedFromInspect, type AlertSeed } from '../../alerts/seed';
import type { AlertRuleSpec } from '../../alerts/spec';
import { RETRY_WINDOW_MS } from '../../alerts/submission';
import { ApiContext } from '../../app/providers';
import type { InspectRequest } from '../../inspector/types';
import { createClock } from '../../state/clock';
import { TimeZoneContext } from '../../state/timeZone';
import { ClockContext } from '../../state/useTimeContext';
import { T } from '../../test/renderApp';
import { PanelAlertEditor } from './PanelAlertEditor';

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('pulsus-dash.alerts.ownerTeam', 'payments');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const K = '00000000000000b1';
const WINDOW = { fromMs: Date.UTC(2026, 10, 19, 12), toMs: Date.UTC(2026, 10, 19, 13) };

const PANEL: DataPanelSpec = {
  id: 'p-1',
  title: 'p99 latency',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  queries: [
    { ref: 'A', lang: 'promql', text: 'histogram_quantile(0.99, sum by (le) (rate(a[5m])))' },
    { ref: 'B', lang: 'promql', text: 'histogram_quantile(0.99, sum by (le) (rate(b[5m])))' },
  ],
  vis: { kind: 'line' },
};

const SRC: PanelSource = {
  board: { uid: 'b-1', title: 'Checkout', version: 7 },
  panel: PANEL,
  stepMs: 15_000,
  vars: new Map(),
  filters: [{ label: 'env', value: 'prod' }],
};

function boardSeed(): AlertSeed {
  const req: InspectRequest = {
    origin: {
      surface: 'board',
      panelId: 'p-1',
      title: 'p99 latency',
      query: { lang: 'promql', text: 'x' },
      window: WINDOW,
      unit: null,
    },
    target: {
      type: 'point',
      vis: 'line',
      key: K,
      labels: { __name__: 'latency', pod: 'a', entity_id: 'checkout-api' },
      name: 'a',
      tMs: WINDOW.fromMs,
      value: 0.8,
    },
    selection: { keys: [K], fromMs: null, toMs: null },
    source: 'pointer',
    returnFocus: null,
  };
  return seedFromInspect(
    req,
    (ref, key) => (ref === 'B' && key === K ? [0.8, 1.2] : []),
    () => 'B',
  );
}

const CREATE: AuthoringRequest = { kind: 'create', panelId: 'p-1' };

async function renderEditor(
  request: AuthoringRequest,
  o: { api?: StubApi; seed?: AlertSeed; clock?: { mono: number; wall: number } } = {},
) {
  const api = o.api ?? new StubApi();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(['session'], await api.getSession());
  const onClose = vi.fn();
  const clock = o.clock ?? { mono: 1_000, wall: T };
  const open = vi.spyOn(window, 'open').mockImplementation(() => null);
  const element = (
    <PanelAlertEditor
      request={request as Exclude<AuthoringRequest, { kind: 'promote' }>}
      src={SRC}
      seed={o.seed ?? { window: WINDOW, threshold: 2 }}
      tenant="demo"
      body={<div data-test-body="">chart</div>}
      onClose={onClose}
      clocks={{ mono: () => clock.mono, wall: () => clock.wall }}
    />
  );
  const router = createMemoryRouter([{ path: '*', element }], {
    initialEntries: ['/t/demo/board/b-1?from=now-1h&to=now&refresh=off'],
  });
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={queryClient}>
      <ApiContext.Provider value={api}>
        <ClockContext.Provider value={createClock(() => T)}>
          <TimeZoneContext.Provider value="UTC">
            <RouterProvider router={router} />
          </TimeZoneContext.Provider>
        </ClockContext.Provider>
      </ApiContext.Provider>
    </QueryClientProvider>,
  );
  const dialog = await screen.findByRole('dialog');
  return { api, onClose, user, dialog, clock, open, queryClient };
}

const valueInput = (d: HTMLElement) =>
  within(d).getByRole<HTMLInputElement>('textbox', { name: 'Threshold value' });

/** A stub create that stores the rule, then loses the answer. */
function loseFirstCreate(api: StubApi) {
  const real = api.createAlertRule.bind(api);
  return vi.spyOn(api, 'createAlertRule').mockImplementationOnce(async (spec, key) => {
    await real(spec, key);
    throw new TypeError('Failed to fetch');
  });
}

async function ruleCount(api: StubApi): Promise<number> {
  return (await api.listAlertRules({})).items.length;
}

describe('the board Inspector seed (ALR-010)', () => {
  it("the series' ref and value, its entity, and the matcher after the board filter", async () => {
    const { api, dialog, user } = await renderEditor(CREATE, { seed: boardSeed() });
    expect(dialog).toHaveAccessibleName('New alert · p99 latency');
    expect(within(dialog).getByText('chart')).toBeTruthy();
    expect(valueInput(dialog).value).toBe('1.2');
    expect(within(dialog).getByRole('button', { name: /Condition query/ })).toHaveTextContent('B');
    expect(within(dialog).getByText('Entity checkout-api')).toBeTruthy();
    expect(within(dialog).getByText(/Checkout › p99 latency/)).toBeTruthy();
    const create = vi.spyOn(api, 'createAlertRule');
    await user.click(
      within(dialog).getByRole('checkbox', {
        name: 'Only this series: pod=a, entity_id=checkout-api',
      }),
    );
    await user.click(within(dialog).getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(1);
    });
    const spec = create.mock.calls[0]?.[0] as AlertRuleSpec;
    expect(spec.filters).toEqual([
      { label: 'env', value: 'prod' },
      { label: 'pod', value: 'a' },
      { label: 'entity_id', value: 'checkout-api' },
    ]);
    expect(spec.condition).toEqual({ type: 'threshold', ref: 'B', op: 'above', value: 1.2 });
    expect(spec.queries.map((q) => q.ref)).toEqual(['B']);
    expect(spec.links?.[0]).toMatchObject({ board: 'b-1', panel: 'p-1', refs: ['B'] });
    expect(spec.links?.[0]?.source.boardVersion).toBe(7);
  });
});

describe('a lost create (review r1 #3)', () => {
  it('pending with the draft inert; Retry sends the same key and spec; one rule; closed', async () => {
    const api = new StubApi();
    const create = loseFirstCreate(api);
    const { dialog, user, onClose } = await renderEditor(CREATE, { api });
    await user.click(within(dialog).getByRole('button', { name: /^Save rule/ }));
    await within(dialog).findByText('No answer yet. Your changes are held until it is known.');
    expect(valueInput(dialog).closest('[inert]')).not.toBeNull();
    expect(await ruleCount(api)).toBe(1);
    await user.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
    expect(create.mock.calls[0]?.[1]).toMatch(/^[0-9a-f]{32}$/);
    expect(await ruleCount(api)).toBe(1);
  });
});

describe('a 413 (#527 review r1 #1)', () => {
  it('a create answered 413 is editable again and says why', async () => {
    const api = new StubApi();
    const create = vi
      .spyOn(api, 'createAlertRule')
      .mockRejectedValueOnce(new ApiError('invalid', 'request body too large'));
    const { dialog, user } = await renderEditor(CREATE, { api });
    await user.click(within(dialog).getByRole('button', { name: /^Save rule/ }));
    expect(await within(dialog).findByText(/request body too large/)).toBeTruthy();
    expect(valueInput(dialog).closest('[inert]')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: /^Save rule/ })).not.toBeDisabled();
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('unresolved (review r2 #1, #3)', () => {
  it('past the window: no Retry; Check alerts opens the filtered list; Discard takes a new key', async () => {
    const api = new StubApi();
    const create = loseFirstCreate(api);
    const clock = { mono: 1_000, wall: T };
    const { dialog, user, open } = await renderEditor(CREATE, { api, clock });
    await user.click(within(dialog).getByRole('button', { name: /^Save rule/ }));
    await within(dialog).findByRole('button', { name: 'Retry' });
    clock.mono += RETRY_WINDOW_MS;
    clock.wall += RETRY_WINDOW_MS;
    await user.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await within(dialog).findByText("We couldn't confirm whether this alert was saved.");
    expect(within(dialog).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    expect(await ruleCount(api)).toBe(1);
    await user.click(within(dialog).getByRole('button', { name: 'Check alerts' }));
    expect(open).toHaveBeenCalledWith(
      `/t/demo/alerts/rules?q=${encodeURIComponent('p99 latency')}`,
      '_blank',
      'noopener',
    );
    expect(valueInput(dialog).value).toBe('2');
    await user.click(within(dialog).getByRole('button', { name: 'Discard and start over' }));
    expect(valueInput(dialog).closest('[inert]')).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(create).toHaveBeenCalledTimes(2);
    });
    expect(create.mock.calls[1]?.[1]).not.toBe(create.mock.calls[0]?.[1]);
  });

  it('a permission revoked before the retry: unresolved, not a new draft', async () => {
    const api = new StubApi();
    const create = loseFirstCreate(api);
    const { dialog, user } = await renderEditor(CREATE, { api });
    await user.click(within(dialog).getByRole('button', { name: /^Save rule/ }));
    await within(dialog).findByRole('button', { name: 'Retry' });
    create.mockRejectedValueOnce(
      new ForbiddenError('alert.rule.write', { owner_team: 'payments' }),
    );
    await user.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await within(dialog).findByText("We couldn't confirm whether this alert was saved.");
    expect(await ruleCount(api)).toBe(1);
  });
});

describe('edit (ALR-095)', () => {
  const LINKED: AlertRuleSpec = {
    title: 'p99 above 1.5',
    ownerTeam: 'payments',
    kind: 'threshold',
    queries: [{ ref: 'A', lang: 'promql', text: PANEL.queries?.[0]?.text ?? '' }],
    condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
    interval: '1m',
    for: '5m',
    severity: 'SEV2',
    links: [
      {
        board: 'b-1',
        panel: 'p-1',
        refs: ['A'],
        origin: true,
        source: { boardVersion: 7, queryHash: `sha256:${'ab'.repeat(32)}` },
      },
    ],
  };

  async function ruleAtV3(api: StubApi): Promise<string> {
    const r = await api.createAlertRule(LINKED);
    await api.saveAlertRule(r.uid, '1', { ...LINKED, for: '6m' });
    await api.saveAlertRule(r.uid, '2', { ...LINKED, for: '5m' });
    return r.uid;
  }

  it('1.8 saves v4 with the links unchanged; Esc closes without a call', async () => {
    const api = new StubApi();
    const uid = await ruleAtV3(api);
    const save = vi.spyOn(api, 'saveAlertRule');
    const first = await renderEditor({ kind: 'edit', panelId: 'p-1', uid }, { api });
    await waitFor(() => {
      expect(valueInput(first.dialog).value).toBe('1.5');
    });
    expect(first.dialog).toHaveAccessibleName('Edit alert · p99 above 1.5');
    await first.user.clear(valueInput(first.dialog));
    await first.user.type(valueInput(first.dialog), '1.8');
    await first.user.click(within(first.dialog).getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(first.onClose).toHaveBeenCalled();
    });
    const head = await api.getAlertRule(uid);
    expect(head.version).toBe(4);
    expect(head.spec.condition.value).toBe(1.8);
    expect(head.spec.links).toEqual(LINKED.links);
    cleanup();
    save.mockClear();
    const second = await renderEditor({ kind: 'edit', panelId: 'p-1', uid }, { api });
    await waitFor(() => {
      expect(valueInput(second.dialog).value).toBe('1.8');
    });
    await second.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(second.onClose).toHaveBeenCalled();
    });
    expect(save).not.toHaveBeenCalled();
    expect((await api.getAlertRule(uid)).version).toBe(4);
  });

  it('a lost save answered 409 with my spec is done; another 409 opens the conflict', async () => {
    const api = new StubApi();
    const uid = await ruleAtV3(api);
    const real = api.saveAlertRule.bind(api);
    const save = vi.spyOn(api, 'saveAlertRule').mockImplementationOnce(async (u, etag, spec) => {
      await real(u, etag, spec);
      throw new TypeError('Failed to fetch');
    });
    const a = await renderEditor({ kind: 'edit', panelId: 'p-1', uid }, { api });
    await waitFor(() => {
      expect(valueInput(a.dialog).value).toBe('1.5');
    });
    await a.user.clear(valueInput(a.dialog));
    await a.user.type(valueInput(a.dialog), '1.8');
    await a.user.click(within(a.dialog).getByRole('button', { name: /^Save rule/ }));
    await a.user.click(await within(a.dialog).findByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(a.onClose).toHaveBeenCalled();
    });
    expect(save).toHaveBeenCalledTimes(2);
    expect((await api.getAlertRule(uid)).version).toBe(4);
    cleanup();

    const b = await renderEditor({ kind: 'edit', panelId: 'p-1', uid }, { api });
    await waitFor(() => {
      expect(valueInput(b.dialog).value).toBe('1.8');
    });
    await api.saveAlertRule(uid, '4', { ...LINKED, condition: { ...LINKED.condition, value: 3 } });
    await b.user.clear(valueInput(b.dialog));
    await b.user.type(valueInput(b.dialog), '2.2');
    await b.user.click(within(b.dialog).getByRole('button', { name: /^Save rule/ }));
    expect(await screen.findByRole('dialog', { name: 'This rule changed' })).toBeTruthy();
  });

  it('a managed rule says so', async () => {
    const api = new StubApi();
    const uid = await ruleAtV3(api);
    vi.spyOn(api, 'saveAlertRule').mockRejectedValueOnce(new RuleManagedError());
    const c = await renderEditor({ kind: 'edit', panelId: 'p-1', uid }, { api });
    await waitFor(() => {
      expect(valueInput(c.dialog).value).toBe('1.5');
    });
    await c.user.clear(valueInput(c.dialog));
    await c.user.type(valueInput(c.dialog), '1.9');
    await c.user.click(within(c.dialog).getByRole('button', { name: /^Save rule/ }));
    expect(await within(c.dialog).findByText(/managed from its source/)).toBeTruthy();
    expect(c.onClose).not.toHaveBeenCalled();
  });
});
