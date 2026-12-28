/**
 * The panel's alert window (#527 §4.2; ALR-010, ALR-095): the drawer seeded from a board inspect,
 * a lost create held and retried with the same key, the unresolved paths, and an edit with Esc and
 * its 409s.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { StubApi } from '../../api/StubApi';
import { stubBacktestChunk } from '../../api/stub/backtest';
import {
  ApiError,
  ForbiddenError,
  ReplayForbiddenError,
  RuleManagedError,
  type BoardSpec,
  type DataPanelSpec,
} from '../../api/types';
import { chunksOf } from '../../alerts/backtest';
import { queryHash } from '../../alerts/links/hash';
import type { AuthoringRequest } from '../../alerts/authoring';
import type { PanelSource } from '../../alerts/fromPanel';
import { seedFromInspect, type AlertSeed } from '../../alerts/seed';
import type { AlertRuleSpec } from '../../alerts/spec';
import { RETRY_WINDOW_MS } from '../../alerts/submission';
import { ApiContext } from '../../app/providers';
import type { InspectRequest } from '../../inspector/types';
import { ChartEngineContext } from '../../engine/index';
import { createClock } from '../../state/clock';
import { TimeZoneContext } from '../../state/timeZone';
import { ClockContext } from '../../state/useTimeContext';
import { summaryOf } from '../../test/backtestKit';
import { fakeEngine, type FakeEngine } from '../../test/fakeEngine';
import { installResizeObserver } from '../../test/fakeResizeObserver';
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
  o: {
    api?: StubApi;
    seed?: AlertSeed;
    clock?: { mono: number; wall: number };
    src?: PanelSource;
    engine?: FakeEngine;
  } = {},
) {
  const api = o.api ?? new StubApi();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(['session'], await api.getSession());
  const onClose = vi.fn();
  const clock = o.clock ?? { mono: 1_000, wall: T };
  const open = vi.spyOn(window, 'open').mockImplementation(() => null);
  const element = (
    <PanelAlertEditor
      request={request as Extract<AuthoringRequest, { kind: 'create' | 'edit' }>}
      src={o.src ?? SRC}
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
            {o.engine === undefined ? (
              <RouterProvider router={router} />
            ) : (
              <ChartEngineContext.Provider value={o.engine}>
                <RouterProvider router={router} />
              </ChartEngineContext.Provider>
            )}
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

  describe('the question before a reload (#769)', () => {
    /** Whether the browser would ask. */
    const asks = (): boolean =>
      !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    async function opened() {
      const api = new StubApi();
      const uid = await ruleAtV3(api);
      const e = await renderEditor({ kind: 'edit', panelId: 'p-1', uid }, { api });
      await waitFor(() => {
        expect(valueInput(e.dialog).value).toBe('1.5');
      });
      const type = async (value: string): Promise<void> => {
        await e.user.clear(valueInput(e.dialog));
        await e.user.type(valueInput(e.dialog), value);
      };
      const save = () => e.user.click(within(e.dialog).getByRole('button', { name: /^Save rule/ }));
      return { ...e, uid, type, save };
    }

    it('none untouched, one once edited, none once the edit is taken back or closed', async () => {
      const e = await opened();
      expect(asks()).toBe(false);
      await e.type('1.8');
      expect(asks()).toBe(true);
      await e.type('1.5');
      expect(asks()).toBe(false);
      await e.type('1.8');
      expect(asks()).toBe(true);
      cleanup();
      expect(asks()).toBe(false);
    });

    it('none once the rule is saved, though its answer is hidden and the window stays', async () => {
      const e = await opened();
      await e.type('1.8');
      vi.spyOn(e.api, 'saveAlertRule').mockRejectedValueOnce(new ReplayForbiddenError());
      await e.save();
      await within(e.dialog).findByText('Saved, but you no longer have access to view it');
      expect(e.onClose).not.toHaveBeenCalled();
      expect(asks()).toBe(false);
    });

    it('none after loading the other version, until it is edited', async () => {
      const e = await opened();
      const theirs = { ...LINKED, condition: { ...LINKED.condition, value: 3 } };
      await e.api.saveAlertRule(e.uid, '3', theirs);
      await e.type('1.8');
      await e.save();
      const conflict = await screen.findByRole('dialog', { name: 'This rule changed' });
      expect(asks()).toBe(true);
      await e.user.click(within(conflict).getByRole('button', { name: 'Load their version' }));
      await waitFor(() => {
        expect(valueInput(e.dialog).value).toBe('3');
      });
      expect(asks()).toBe(false);
      await e.type('4');
      expect(asks()).toBe(true);
    });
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

describe('drawer link chip (#674 §4.3; ALR-096 AC 3, r1 #3)', () => {
  const boardSpec = (queries: DataPanelSpec['queries'] | null): BoardSpec =>
    ({
      title: 'Checkout',
      panels: queries === null ? [] : [{ ...PANEL, queries }],
      sections: [],
    }) as unknown as BoardSpec;
  const A1 = {
    ref: 'A',
    lang: 'promql',
    text: 'histogram_quantile(0.99, sum by (le) (rate(a[1m])))',
  } as const;

  /** A stub board with PANEL, a rule at v7 linked to it, then the panel's A changed (or removed). */
  async function drifted(api: StubApi, next: 'changed' | 'removed' = 'changed') {
    const b = await api.createBoard('demo', boardSpec(PANEL.queries ?? []));
    const src: PanelSource = { ...SRC, board: { uid: b.uid, title: b.title, version: b.version } };
    const spec: AlertRuleSpec = {
      title: 'p99 above 1.5',
      ownerTeam: 'payments',
      kind: 'threshold',
      queries: [PANEL.queries?.[0] ?? A1],
      condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
      interval: '1m',
      for: '5m',
      severity: 'SEV2',
      links: [
        {
          board: b.uid,
          panel: 'p-1',
          refs: ['A'],
          origin: true,
          source: { boardVersion: b.version, queryHash: queryHash(PANEL.queries ?? [], ['A']) },
        },
      ],
    };
    const r = await api.createAlertRule(spec);
    for (let v = 1; v < 7; v++) {
      await api.saveAlertRule(r.uid, String(v), { ...spec, for: v % 2 === 1 ? '6m' : '5m' });
    }
    await api.saveBoard(
      'demo',
      b.uid,
      b.etag,
      boardSpec(next === 'removed' ? null : [A1, ...(PANEL.queries ?? []).slice(1)]),
    );
    return { uid: r.uid, src, board: b.uid };
  }

  const chipOf = (d: HTMLElement): HTMLElement => {
    const c = d.querySelector<HTMLElement>('[data-link-chip]');
    if (c === null) throw new Error('no link chip');
    return c;
  };

  it('drifted: the state and its actions; a clean re-sync takes the new head', async () => {
    const api = new StubApi();
    const { uid, src } = await drifted(api);
    const e = await renderEditor({ kind: 'edit', panelId: 'p-1', uid }, { api, src });
    await waitFor(() => {
      expect(chipOf(e.dialog)).toHaveTextContent(
        '≠ Panel query changed since this alert was created',
      );
    });
    expect(within(e.dialog).getByRole('button', { name: 'Compare' })).toBeInTheDocument();
    await e.user.click(within(e.dialog).getByRole('button', { name: 'Re-sync…' }));
    const nested = await screen.findByRole('dialog', { name: /^Re-sync · / });
    const confirm = await within(nested).findByRole('button', { name: 'Re-sync to v8' });
    await waitFor(() => {
      expect(confirm).toBeEnabled();
    });
    await e.user.click(confirm);
    await waitFor(() => {
      expect(chipOf(e.dialog)).toHaveTextContent('In sync');
    });
    expect(within(e.dialog).queryByRole('button', { name: 'Compare' })).toBeNull();
    expect(e.onClose).not.toHaveBeenCalled();
    expect((await api.getAlertRule(uid)).version).toBe(8);
  });

  it('a dirty draft: Confirm is disabled until saved or discarded', async () => {
    const api = new StubApi();
    const { uid, src } = await drifted(api);
    const e = await renderEditor({ kind: 'edit', panelId: 'p-1', uid }, { api, src });
    await waitFor(() => {
      expect(valueInput(e.dialog).value).toBe('1.5');
    });
    await e.user.clear(valueInput(e.dialog));
    await e.user.type(valueInput(e.dialog), '1.8');
    await e.user.click(within(e.dialog).getByRole('button', { name: 'Re-sync…' }));
    const nested = await screen.findByRole('dialog', { name: /^Re-sync · / });
    const confirm = await within(nested).findByRole('button', { name: 'Re-sync to v8' });
    expect(confirm).toBeDisabled();
    expect(nested).toHaveTextContent('Save or discard your changes first');
  });

  it('unlinked: the reason and no actions; a create has no state', async () => {
    const api = new StubApi();
    const { uid, src } = await drifted(api, 'removed');
    const e = await renderEditor({ kind: 'edit', panelId: 'p-1', uid }, { api, src });
    await waitFor(() => {
      expect(chipOf(e.dialog)).toHaveTextContent('Unlinked · panel removed');
    });
    expect(within(e.dialog).queryByRole('button', { name: 'Compare' })).toBeNull();
    expect(within(e.dialog).queryByRole('button', { name: 'Re-sync…' })).toBeNull();
    cleanup();
    const c = await renderEditor(CREATE, { api });
    const chip = chipOf(c.dialog);
    for (const t of ['In sync', 'Not checked', 'Unlinked', 'not yet checked']) {
      expect(chip).not.toHaveTextContent(t);
    }
  });

  it('re-synced elsewhere meanwhile: the current head through the same path', async () => {
    const api = new StubApi();
    const { uid, src, board } = await drifted(api);
    const e = await renderEditor({ kind: 'edit', panelId: 'p-1', uid }, { api, src });
    await waitFor(() => {
      expect(valueInput(e.dialog).value).toBe('1.5');
    });
    await e.user.click(within(e.dialog).getByRole('button', { name: 'Re-sync…' }));
    const nested = await screen.findByRole('dialog', { name: /^Re-sync · / });
    const confirm = await within(nested).findByRole('button', { name: 'Re-sync to v8' });
    // Another client re-syncs first.
    const d = await api.getAlertRuleLinkDrift(uid, board, 'p-1');
    await api.resyncAlertRuleLink(uid, d.etag, board, 'p-1', {
      boardVersion: d.boardVersion ?? 0,
      panelHash: d.panelHash ?? '',
    });
    await e.user.click(confirm);
    expect(await within(e.dialog).findByText('Already re-synced: version 8')).toBeInTheDocument();
    await waitFor(() => {
      expect(chipOf(e.dialog)).toHaveTextContent('In sync');
    });
    const save = vi.spyOn(api, 'saveAlertRule');
    await e.user.clear(valueInput(e.dialog));
    await e.user.type(valueInput(e.dialog), '1.8');
    await e.user.click(within(e.dialog).getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(save).toHaveBeenCalled();
    });
    const [, etag, spec] = save.mock.calls[0] ?? [];
    expect(etag).toBe('8');
    expect(spec?.queries[0]?.text).toBe(A1.text);
  });
});

describe('the backtest in the drawer (#673 §4.1–§4.3; ALR-095, ALR-011, T16 §4.5)', () => {
  beforeEach(() => {
    installResizeObserver();
  });
  const MIN = 60_000;
  const NOW = Math.floor(T / MIN) * MIN;
  const UNIT_PANEL: DataPanelSpec = { ...PANEL, vis: { kind: 'line', unit: { id: 'seconds' } } };
  const SRC_S: PanelSource = { ...SRC, panel: UNIT_PANEL };
  const SPEC: AlertRuleSpec = {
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
  // One series at 1 m: 1.0 but for bumps of 8 m at 1.6, 12 m at 1.6 and 20 m at 2.0, so
  // "> 1.5 for 5m" fires 3 times, "> 1.8 for 5m" once and "> 1.5 for 10m" twice.
  const BUMPS: [number, number, number][] = [
    [NOW - 3 * 60 * MIN, 8, 1.6],
    [NOW - 2 * 60 * MIN, 12, 1.6],
    [NOW - 60 * MIN, 20, 2.0],
  ];
  const valueAt = (t: number): number => {
    for (const [from, len, v] of BUMPS) if (t >= from && t < from + len * MIN) return v;
    return 1;
  };

  async function editing(o: { api?: StubApi; spec?: AlertRuleSpec } = {}) {
    const api = o.api ?? new StubApi();
    const r = await api.createAlertRule(o.spec ?? SPEC);
    const chunks = vi
      .spyOn(api, 'backtestChunk')
      .mockImplementation((req) =>
        Promise.resolve(stubBacktestChunk(req, 0, [{ pod: 'a' }], (_s, t) => valueAt(t))),
      );
    const engine = fakeEngine();
    const view = await renderEditor(
      { kind: 'edit', panelId: 'p-1', uid: r.uid },
      {
        api,
        engine,
        src: SRC_S,
      },
    );
    await waitFor(() => {
      expect(engine.frames.length).toBeGreaterThan(0);
    });
    act(() => {
      engine.frames.at(-1)?.emit('a11y', summaryOf(0, 3, NOW - 7 * 1_440 * MIN, NOW));
    });
    const figure = (name: RegExp) => {
      const box = view.dialog.querySelector<HTMLElement>('[data-backtest-figures]');
      if (box === null) throw new Error('no figures');
      return within(box).getByText(name);
    };
    return { ...view, uid: r.uid, version: r.version, chunks, engine, figure };
  }

  it('drawer drag', async () => {
    const v = await editing();
    await waitFor(() => {
      expect(v.figure(/^Would have fired/)).toHaveTextContent('Would have fired · 3');
    });
    const calls = v.chunks.mock.calls.length;
    const slider = within(v.dialog).getByRole('slider', { name: 'Alert threshold' });
    fireEvent.pointerDown(slider, { pointerId: 1, clientY: 110, button: 0 });
    fireEvent.pointerMove(slider, { pointerId: 1, clientY: 90 });
    fireEvent.pointerUp(slider, { pointerId: 1, clientY: 90 });
    await waitFor(() => {
      expect(v.figure(/^Would have fired/)).toHaveTextContent('Would have fired · 1');
    });
    expect(within(v.dialog).getByText('⚠ SEV2 > 1.8 s · 5m')).toBeTruthy();
    expect(valueInput(v.dialog).value).toBe('1.8');
    expect(v.chunks.mock.calls.length).toBe(calls);
    const save = vi.spyOn(v.api, 'saveAlertRule');
    await v.user.click(within(v.dialog).getByRole('button', { name: /^Save rule/ }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
    });
    expect(save.mock.calls[0]?.[1]).toBe(String(v.version));
    expect((save.mock.calls[0]?.[2] as AlertRuleSpec).condition.value).toBe(1.8);
    cleanup();

    const again = await editing();
    const s2 = within(again.dialog).getByRole('slider', { name: 'Alert threshold' });
    fireEvent.pointerDown(s2, { pointerId: 1, clientY: 110, button: 0 });
    fireEvent.pointerMove(s2, { pointerId: 1, clientY: 90 });
    fireEvent.pointerUp(s2, { pointerId: 1, clientY: 90 });
    const save2 = vi.spyOn(again.api, 'saveAlertRule');
    await again.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(again.onClose).toHaveBeenCalled();
    });
    expect(save2).not.toHaveBeenCalled();
  });

  it('for change no refetch', async () => {
    const v = await editing();
    await waitFor(() => {
      expect(v.figure(/^Would have fired/)).toHaveTextContent('Would have fired · 3');
    });
    const calls = v.chunks.mock.calls.length;
    const forField = within(v.dialog).getAllByRole('textbox', { name: 'For' })[0];
    if (forField === undefined) throw new Error('no For');
    await v.user.clear(forField);
    await v.user.type(forField, '10m');
    await waitFor(() => {
      expect(v.figure(/^Would have fired/)).toHaveTextContent('Would have fired · 2');
    });
    expect(v.chunks.mock.calls.length).toBe(calls);
  });

  it('window and states', async () => {
    const v = await editing();
    await v.user.click(within(v.dialog).getByRole('radio', { name: '1 d' }));
    await waitFor(() => {
      const last = v.chunks.mock.calls.at(-1)?.[0];
      expect(last === undefined ? 0 : last.to - last.from).toBeLessThanOrEqual(1_440 * MIN);
    });
    expect(within(v.dialog).getByRole('radio', { name: '30 d' })).not.toBeDisabled();
    // No incident history: matched and lead say so.
    expect(v.figure(/^Matched incidents/)).toHaveTextContent('Matched incidents · —');
    cleanup();

    const fast = await editing({ spec: { ...SPEC, interval: '30s' } });
    expect(within(fast.dialog).getByRole('radio', { name: '30 d' })).toBeDisabled();
    cleanup();

    const api = new StubApi();
    const failing = vi.spyOn(api, 'backtestChunk');
    const r = await api.createAlertRule(SPEC);
    failing.mockRejectedValue(new ApiError('internal', 'boom'));
    const f = await renderEditor({ kind: 'edit', panelId: 'p-1', uid: r.uid }, { api, src: SRC_S });
    expect(await within(f.dialog).findByText('The backtest could not run')).toBeTruthy();
    cleanup();

    const api2 = new StubApi();
    const r2 = await api2.createAlertRule(SPEC);
    const head = await api2.getAlertRule(r2.uid);
    vi.spyOn(api2, 'getAlertRule').mockResolvedValue({
      ...head,
      spec: { ...head.spec, condition: { type: 'anomaly', ref: 'A' } },
    });
    const u = await renderEditor(
      { kind: 'edit', panelId: 'p-1', uid: r2.uid },
      {
        api: api2,
        src: SRC_S,
      },
    );
    expect(await within(u.dialog).findByText('No backtest for this condition yet')).toBeTruthy();
    cleanup();

    const api3 = new StubApi();
    vi.spyOn(api3, 'backtestContext').mockReturnValue(new Promise(() => undefined));
    const pending = await editing({ api: api3 });
    await waitFor(() => {
      expect(pending.figure(/^Pages \/ month/).closest('[aria-busy]')).toHaveAttribute(
        'aria-busy',
        'true',
      );
    });
  });

  it('the shared hook keeps the drawer as it was (#627 §3.3)', async () => {
    // A condition the core cannot simulate: the notice, no handle, and its 7 d still read.
    const api = new StubApi();
    const r = await api.createAlertRule(SPEC);
    const head = await api.getAlertRule(r.uid);
    vi.spyOn(api, 'getAlertRule').mockResolvedValue({
      ...head,
      spec: { ...head.spec, condition: { type: 'anomaly', ref: 'A' } },
    });
    const chunks = vi
      .spyOn(api, 'backtestChunk')
      .mockImplementation((req) =>
        Promise.resolve(stubBacktestChunk(req, 0, [{ pod: 'a' }], (_s, t) => valueAt(t))),
      );
    const u = await renderEditor({ kind: 'edit', panelId: 'p-1', uid: r.uid }, { api, src: SRC_S });
    expect(await within(u.dialog).findByText('No backtest for this condition yet')).toBeTruthy();
    const want = chunksOf({ fromMs: NOW - 7 * 1_440 * MIN, toMs: NOW }, MIN).length + 1;
    await waitFor(() => {
      expect(chunks).toHaveBeenCalledTimes(want);
    });
    expect(within(u.dialog).getByRole('radio', { name: '7 d' })).toBeChecked();
    expect(within(u.dialog).queryByRole('slider', { name: 'Alert threshold' })).toBeNull();
    expect(u.dialog.querySelector('[data-backtest-figures]')).toBeNull();
    cleanup();

    // A new rule: 7 d, no Fired row and no overlay read; its handle is there.
    const api2 = new StubApi();
    const overlays = vi.spyOn(api2, 'getBoardAlertOverlays');
    vi.spyOn(api2, 'backtestChunk').mockImplementation((req) =>
      Promise.resolve(stubBacktestChunk(req, 0, [{ pod: 'a' }], (_s, t) => valueAt(t))),
    );
    const engine = fakeEngine();
    const n = await renderEditor(CREATE, { api: api2, engine, src: SRC_S });
    await waitFor(() => {
      expect(engine.frames.length).toBeGreaterThan(0);
    });
    act(() => {
      engine.frames.at(-1)?.emit('a11y', summaryOf(0, 3, NOW - 7 * 1_440 * MIN, NOW));
    });
    expect(within(n.dialog).getByRole('radio', { name: '7 d' })).toBeChecked();
    await within(n.dialog).findByRole('slider', { name: 'Alert threshold' });
    expect(within(n.dialog).queryByText('Fired')).toBeNull();
    expect(overlays).not.toHaveBeenCalled();
  });
});

// #888 A3f (ALR-098): a variable whose All is its listed values.
describe('unit:all-listed: the alert window', () => {
  const POD_PANEL: DataPanelSpec = {
    id: 'p-1',
    title: 'Errors of All',
    grid: { x: 0, y: 0, w: 6, h: 8 },
    query: { lang: 'promql', text: 'sum(errors{pod=~"$pod"})' },
    vis: { kind: 'line' },
  };
  const src = (every: boolean, values: readonly string[] | null): PanelSource => ({
    ...SRC,
    panel: POD_PANEL,
    vars: new Map([['pod', values === null ? { all: '.+' } : { values }]]),
    listed: [{ name: 'pod', label: 'Pod', values, every }],
  });
  const saved = async (api: StubApi, user: ReturnType<typeof userEvent.setup>, d: HTMLElement) => {
    const create = vi.spyOn(api, 'createAlertRule');
    await user.click(within(d).getByRole('button', { name: 'Save rule' }));
    await waitFor(() => {
      expect(create).toHaveBeenCalled();
    });
    const s = create.mock.calls[0]?.[0];
    return [s?.vars, s?.varAll];
  };
  const EVERY = 'Watches every value of Pod, new ones too. Its number can differ from the panel’s.';
  const NOW = 'Watches the 2 values of Pod there are now. New ones aren’t watched.';

  it('every value, unless only today’s are chosen', async () => {
    const { api, user, dialog } = await renderEditor(CREATE, { src: src(true, ['a', 'b']) });
    expect(within(dialog).getByText(EVERY)).toBeInTheDocument();
    const only = within(dialog).getByRole('checkbox', { name: 'Only today’s 2 values' });
    // The line of the other variables would say the opposite.
    expect(within(dialog).queryByText('bound to these values')).toBeNull();
    expect(only).not.toBeChecked();
    await user.click(only);
    expect(within(dialog).getByText(NOW)).toBeInTheDocument();
    expect(within(dialog).queryByText(EVERY)).toBeNull();
    expect(await saved(api, user, dialog)).toEqual([{ pod: ['a', 'b'] }, undefined]);
    cleanup();
    const again = await renderEditor(CREATE, { src: src(true, ['a', 'b']) });
    expect(await saved(again.api, again.user, again.dialog)).toEqual([{ pod: [] }, { pod: '.+' }]);
  });

  it('too many for a rule: every value and no choice', async () => {
    const { dialog } = await renderEditor(CREATE, { src: src(true, null) });
    expect(within(dialog).getByText(EVERY)).toBeInTheDocument();
    expect(within(dialog).queryByRole('checkbox', { name: /Only today/ })).toBeNull();
  });

  it('a use that isn’t whole: the values of now, and that new ones aren’t watched', async () => {
    const { api, user, dialog } = await renderEditor(CREATE, { src: src(false, ['a', 'b']) });
    expect(within(dialog).getByText(NOW)).toBeInTheDocument();
    expect(within(dialog).queryByRole('checkbox', { name: /Only today/ })).toBeNull();
    expect(await saved(api, user, dialog)).toEqual([{ pod: ['a', 'b'] }, undefined]);
  });
});
