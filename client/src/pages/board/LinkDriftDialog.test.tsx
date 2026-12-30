/**
 * The link's Compare and Re-sync dialog (#674 §4.2; ALR-096 AC 2, 3, T16-036 AC 7, r1 #1, #2,
 * r2 #1, r3 #1): the paired read, the per-ref diff, the before and after previews of the exact spec
 * the server saves, the confirm with its re-confirm and refusals.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import {
  ApiError,
  ForbiddenError,
  RuleManagedError,
  type AlertRule,
  type BoardSpec,
  type PreviewDraft,
} from '../../api/types';
import { queryHash } from '../../alerts/links/hash';
import { resyncedSpec, specPreviewDraft } from '../../alerts/links/resync';
import type { AlertRuleSpec, RuleQuery } from '../../alerts/spec';
import { ApiContext } from '../../app/providers';
import { createClock } from '../../state/clock';
import { TimeZoneContext } from '../../state/timeZone';
import { ClockContext } from '../../state/useTimeContext';
import { T } from '../../test/renderApp';
import { LinkDriftDialog } from './LinkDriftDialog';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const grid = { x: 0, y: 0, w: 6, h: 8 };
const A5: RuleQuery = { ref: 'A', lang: 'promql', text: 'rate(x[5m])' };
const A1: RuleQuery = { ref: 'A', lang: 'promql', text: 'rate(x[1m])' };
const B: RuleQuery = { ref: 'B', lang: 'promql', text: 'up' };

/** A one-query panel holds it as `query` (A); more as `queries`. */
const boardSpec = (
  queries: readonly RuleQuery[],
  title = 'Checkout',
  variables?: BoardSpec['variables'],
): BoardSpec => {
  const [only] = queries;
  const q =
    queries.length === 1 && only !== undefined
      ? { query: Object.fromEntries(Object.entries(only).filter(([k]) => k !== 'ref')) }
      : { queries };
  return {
    title,
    ...(variables === undefined ? {} : { variables }),
    panels: [{ id: 'p-1', title: 'Rate', grid, ...q, vis: { kind: 'line' } }],
    sections: [],
  } as unknown as BoardSpec;
};

interface Fixture {
  readonly api: StubApi;
  readonly uid: string;
  readonly board: string;
  /** Saves the board's panel with these queries. */
  readonly saveBoard: (qs: readonly RuleQuery[]) => Promise<void>;
}

/**
 * Board `b` at v42 whose p-1 shows `panel` (refs `refs`), a rule at v7 over `rule` linked from
 * v42, then the board saved as v43 showing `next`.
 */
async function fixture(
  o: {
    rule?: readonly RuleQuery[];
    panel?: readonly RuleQuery[];
    next?: readonly RuleQuery[];
    refs?: readonly string[];
    /** What the rule binds. */
    vars?: Pick<AlertRuleSpec, 'vars' | 'varAll'>;
    variables?: BoardSpec['variables'];
  } = {},
): Promise<Fixture> {
  const api = new StubApi();
  const panelQs = o.panel ?? [A5, B];
  const refs = o.refs ?? ['A', 'B'];
  const b = await api.createBoard('demo', boardSpec(panelQs));
  let etag = b.etag;
  // Saved 41 times: v42, titled Checkout again.
  for (let i = 0; i < 41; i++) {
    const title = i === 40 ? 'Checkout' : `Checkout ${String(i)}`;
    const out = await api.saveBoard('demo', b.uid, etag, boardSpec(panelQs, title));
    etag = out.board.etag;
  }
  const spec: AlertRuleSpec = {
    title: 'checkout rate',
    ownerTeam: 'payments',
    kind: 'threshold',
    queries: o.rule ?? [A5, B],
    condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
    interval: '1m',
    for: '5m',
    severity: 'SEV2',
    ...o.vars,
    links: [
      {
        board: b.uid,
        panel: 'p-1',
        refs,
        origin: true,
        source: { boardVersion: 42, queryHash: queryHash(panelQs, refs) },
      },
    ],
  };
  const r = await api.createAlertRule(spec);
  for (let v = 1; v < 7; v++) {
    await api.saveAlertRule(r.uid, String(v), { ...spec, for: v % 2 === 1 ? '6m' : '5m' });
  }
  const saveBoard = async (qs: readonly RuleQuery[]) => {
    const out = await api.saveBoard('demo', b.uid, etag, boardSpec(qs, 'Checkout', o.variables));
    etag = out.board.etag;
  };
  await saveBoard(o.next ?? [A1, B]);
  return { api, uid: r.uid, board: b.uid, saveBoard };
}

async function renderDialog(
  f: Fixture,
  o: { view?: 'compare' | 'resync'; blocked?: string | null; queryClient?: QueryClient } = {},
) {
  const queryClient =
    o.queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(['session'], await f.api.getSession());
  const onResynced = vi.fn<(rule: AlertRule, message: string) => void>();
  const onClose = vi.fn();
  const element = (
    <LinkDriftDialog
      uid={f.uid}
      board={f.board}
      panel="p-1"
      where="Checkout › Rate"
      view={o.view ?? 'compare'}
      resyncBlocked={o.blocked ?? null}
      onResynced={onResynced}
      onClose={onClose}
    />
  );
  const router = createMemoryRouter([{ path: '*', element }], {
    initialEntries: ['/t/demo/alerts/rules/x?from=now-1h&to=now&refresh=off'],
  });
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={queryClient}>
      <ApiContext.Provider value={f.api}>
        <ClockContext.Provider value={createClock(() => T)}>
          <TimeZoneContext.Provider value="UTC">
            <RouterProvider router={router} />
          </TimeZoneContext.Provider>
        </ClockContext.Provider>
      </ApiContext.Provider>
    </QueryClientProvider>,
  );
  const dialog = await screen.findByRole('dialog');
  return { dialog, user, onResynced, onClose, queryClient };
}

const bodies = (spy: { mock: { calls: unknown[][] } }): PreviewDraft[] =>
  spy.mock.calls.map((c) => (c[0] as { draft: PreviewDraft }).draft);
const texts = (spy: { mock: { calls: unknown[][] } }, ref = 'A'): string[] =>
  bodies(spy).map((d) => d.queries.find((q) => q.ref === ref)?.text ?? '');
const confirmOf = (d: HTMLElement) => within(d).getByRole('button', { name: /^Re-sync to v/ });

describe('compare and confirm (ALR-096 AC 2, 3)', () => {
  it('the diff, the previews, the confirm and the acceptance', async () => {
    const f = await fixture();
    const preview = vi.spyOn(f.api, 'previewAlertRule');
    const r = await renderDialog(f);
    await within(r.dialog).findByText('Rule · v7 (from board v42)');
    expect(r.dialog).toHaveAccessibleName('Compare · Checkout › Rate');
    expect(within(r.dialog).getByText('Panel · board v43')).toBeInTheDocument();
    const rowA = r.dialog.querySelector('[data-ref="A"]');
    expect(rowA?.querySelector('del')?.textContent).toBe('5m');
    expect(rowA?.querySelector('ins')?.textContent).toBe('1m');
    expect(r.dialog.querySelector('[data-ref="B"]')).toHaveTextContent('Unchanged');
    expect(preview).not.toHaveBeenCalled();

    await r.user.click(within(r.dialog).getByRole('button', { name: 'Re-sync…' }));
    expect(r.dialog).toHaveAccessibleName('Re-sync · Checkout › Rate');
    await waitFor(() => {
      expect(texts(preview)).toEqual(expect.arrayContaining(['rate(x[5m])', 'rate(x[1m])']));
    });
    expect(within(r.dialog).getByText('Before · v7')).toBeInTheDocument();
    expect(within(r.dialog).getByText('After · v8')).toBeInTheDocument();
    const invalidate = vi.spyOn(r.queryClient, 'invalidateQueries');
    await r.user.click(confirmOf(r.dialog));
    await waitFor(() => {
      expect(r.onClose).toHaveBeenCalled();
    });
    expect(r.queryClient.getQueryData<AlertRule>(['alertRule', f.uid])?.version).toBe(8);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['data', 'alerts'] });
    expect(r.onResynced).toHaveBeenCalledWith(
      expect.objectContaining({ version: 8 }),
      'Re-synced: version 8',
    );
  });
});

describe('language change (r3 #1)', () => {
  it('previews and saves the panel language per query', async () => {
    const L: RuleQuery = { ref: 'A', lang: 'logql', text: 'sum(rate({app="x"}[1m]))' };
    const f = await fixture({ rule: [A5], panel: [A5], refs: ['A'], next: [L] });
    const preview = vi.spyOn(f.api, 'previewAlertRule');
    const head = await f.api.getAlertRule(f.uid);
    const drift = await f.api.getAlertRuleLinkDrift(f.uid, f.board, 'p-1');
    const r = await renderDialog(f, { view: 'resync' });
    await waitFor(() => {
      expect(bodies(preview).map((d) => d.queries[0]?.lang)).toEqual(
        expect.arrayContaining(['promql', 'logql']),
      );
    });
    await r.user.click(confirmOf(r.dialog));
    await waitFor(() => {
      expect(r.onClose).toHaveBeenCalled();
    });
    const saved = await f.api.getAlertRule(f.uid);
    expect(saved.version).toBe(8);
    expect(saved.spec.queries).toEqual(resyncedSpec(head.spec, drift).queries);
    expect(saved.spec.queries[0]?.lang).toBe('logql');
  });
});

describe('a data interval of an added query (ADR-0092)', () => {
  const E: RuleQuery = { ref: 'C', lang: 'expression', text: 'A * 2' };
  const next = (dataInterval: string) => [
    A5,
    { ...B, dataInterval } as RuleQuery,
    { ...E, text: 'A / B' },
  ];
  it('is shown and saved', async () => {
    const f = await fixture({ rule: [A5, E], panel: [A5, E], refs: ['C'], next: next('1m') });
    const r = await renderDialog(f, { view: 'resync' });
    await waitFor(() => {
      expect(r.dialog.querySelector('[data-ref="B"]')).toHaveTextContent('Data interval 1m');
    });
    await r.user.click(confirmOf(r.dialog));
    await waitFor(() => {
      expect(r.onClose).toHaveBeenCalled();
    });
    const saved = await f.api.getAlertRule(f.uid);
    expect(saved.spec.queries.find((q) => q.ref === 'B')?.scrapeMs).toBe(60_000);
  });

  it('an expression whose interval is raised says so, also when its text stays', async () => {
    const own = { ...E, scrapeMs: 60_000 };
    const f = await fixture({ rule: [A5, own], panel: [A5, E], refs: ['C'], next: next('5m') });
    const r = await renderDialog(f);
    await waitFor(() => {
      const row = r.dialog.querySelector('[data-ref="C"]');
      expect(row).toHaveTextContent('Data interval 1m');
      expect(row).toHaveTextContent('Data interval becomes 5m');
    });
    cleanup();
    // C names A only and was set below it; the change is A's text.
    const low = { ...own, scrapeMs: 30_000 };
    const A60 = { ...A5, scrapeMs: 60_000 };
    const g = await fixture({ rule: [A60, low], panel: [A5, E], refs: ['C'], next: [A1, E] });
    const s = await renderDialog(g);
    await waitFor(() => {
      expect(s.dialog.querySelector('[data-ref="C"][data-same]')).toHaveTextContent(
        'Data interval becomes 1m',
      );
    });
  });

  it('a replaced query says that its interval is raised, and so does an expression over it (#883)', async () => {
    const own = { ...E, scrapeMs: 60_000 };
    const f = await fixture({
      rule: [{ ...A5, scrapeMs: 60_000 }, own],
      panel: [A5],
      refs: ['A'],
      next: [{ ...A1, dataInterval: '5m' } as RuleQuery],
    });
    const r = await renderDialog(f);
    await waitFor(() => {
      const row = r.dialog.querySelector('[data-ref="A"]');
      expect(row).toHaveTextContent('Data interval 1m');
      expect(row).toHaveTextContent('Data interval becomes 5m');
    });
    // C is no part of the link.
    expect(r.dialog.querySelector('[data-ref="C"][data-same]')).toHaveTextContent(
      'Data interval becomes 5m',
    );
    await r.user.click(within(r.dialog).getByRole('button', { name: 'Re-sync…' }));
    await r.user.click(confirmOf(r.dialog));
    await waitFor(() => {
      expect(r.onClose).toHaveBeenCalled();
    });
    const saved = await f.api.getAlertRule(f.uid);
    expect(saved.spec.queries.map((q) => q.scrapeMs)).toEqual([300_000, 300_000]);
  });

  it.each([
    ['listed values: said in Compare, no Confirm', { allMode: 'listed' as const }, true],
    ['the pattern .+: nothing to say', { allValue: '.+' }, false],
  ])('a rule on every value, the board’s All is %s (#888)', async (_, more, refused) => {
    const q = (text: string): RuleQuery => ({ ref: 'A', lang: 'promql', text });
    const f = await fixture({
      rule: [q('x{pod=~"$pod"}')],
      panel: [q('x{pod=~"$pod"}')],
      refs: ['A'],
      next: [q('x{pod=~"$pod:.*"}')],
      vars: { vars: { pod: [] }, varAll: { pod: '.+' } },
      variables: [
        {
          name: 'pod',
          label: 'Pod',
          kind: 'custom',
          values: ['a'],
          multi: true,
          includeAll: true,
          sort: 'none',
          ...more,
        },
      ],
    });
    const r = await renderDialog(f);
    const resync = await within(r.dialog).findByRole('button', { name: 'Re-sync…' });
    const said = within(r.dialog).queryByText(/watches All of a variable.*Make the alert again/);
    expect(said !== null).toBe(refused);
    await r.user.click(resync);
    expect((confirmOf(r.dialog) as HTMLButtonElement).disabled).toBe(refused);
  });

  // The rule has B, but not in its part of the link: the drift has no rule side of it.
  it('a query that the rule has already, with an interval of its own, refuses nothing (#883)', async () => {
    const f = await fixture({
      rule: [A5, { ...B, scrapeMs: 60_000 }, E],
      panel: [A5, E],
      refs: ['C'],
      next: next('$res'),
    });
    const r = await renderDialog(f, { view: 'resync' });
    await waitFor(() => {
      expect(r.dialog.querySelector('[data-ref="B"][data-same]')).toHaveTextContent('Unchanged');
    });
    expect(confirmOf(r.dialog)).toBeEnabled();
    await r.user.click(confirmOf(r.dialog));
    await waitFor(() => {
      expect(r.onClose).toHaveBeenCalled();
    });
  });

  it('a replaced query whose interval the rule does not know keeps its own, and says so (#883)', async () => {
    const f = await fixture({
      rule: [{ ...A5, scrapeMs: 60_000 }],
      panel: [A5],
      refs: ['A'],
      next: [{ ...A1, dataInterval: '$res' } as RuleQuery],
    });
    const r = await renderDialog(f, { view: 'resync' });
    expect(
      await within(r.dialog).findByText(
        /data interval is \$res.*keeps its own, 1m\. It can miss data/,
      ),
    ).toBeInTheDocument();
    expect(confirmOf(r.dialog)).toBeEnabled();
  });

  it.each([
    ['drifted', 'x{pod=~"$pod",a="1"}'],
    ['in sync', 'x{pod=~"$pod"}'],
  ])('says that the rule is narrower than the panel, %s (#883)', async (_, text) => {
    const q = (t: string): RuleQuery => ({ ref: 'A', lang: 'promql', text: t });
    const f = await fixture({
      rule: [q('x{pod=~"$pod"}')],
      panel: [q('x{pod=~"$pod"}')],
      refs: ['A'],
      next: [q(text)],
      vars: { vars: { pod: [] }, varAll: { pod: '.+' } },
      variables: [
        {
          name: 'pod',
          label: 'Pod',
          kind: 'custom',
          values: ['a'],
          multi: true,
          includeAll: true,
          sort: 'none',
        },
      ],
    });
    const r = await renderDialog(f);
    expect(await within(r.dialog).findByRole('note')).toHaveTextContent(
      'Query A: with All of $pod the panel can now show series that this rule doesn’t watch, since the rule keeps .+',
    );
  });

  it('a variable that the rule has no value for: says what to do, and no Confirm', async () => {
    const f = await fixture({ rule: [A5, E], panel: [A5, E], refs: ['C'], next: next('$res') });
    const r = await renderDialog(f, { view: 'resync' });
    expect(
      await within(r.dialog).findByText(/neither a value for it nor an interval/),
    ).toBeInTheDocument();
    expect(confirmOf(r.dialog)).toBeDisabled();
  });
});

describe('mixed language refused (r3 #1)', () => {
  it('says why, disables Confirm and asks no after preview', async () => {
    const D: RuleQuery = { ref: 'D', lang: 'promql', text: 'up' };
    const L: RuleQuery = { ref: 'A', lang: 'logql', text: 'sum(rate({app="x"}[1m]))' };
    const f = await fixture({ rule: [A5, D], panel: [A5], refs: ['A'], next: [L] });
    const preview = vi.spyOn(f.api, 'previewAlertRule');
    const post = vi.spyOn(f.api, 'resyncAlertRuleLink');
    const r = await renderDialog(f, { view: 'resync' });
    expect(
      await within(r.dialog).findByText('Use one query language for every query'),
    ).toBeInTheDocument();
    expect(confirmOf(r.dialog)).toBeDisabled();
    await waitFor(() => {
      expect(texts(preview)).toContain('rate(x[5m])');
    });
    expect(bodies(preview).some((d) => d.queries.some((q) => q.lang === 'logql'))).toBe(false);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('cached old head (r1 #2)', () => {
  it('reads the head with the drift, never from the cache', async () => {
    const f = await fixture();
    const preview = vi.spyOn(f.api, 'previewAlertRule');
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const old = await f.api.getAlertRule(f.uid);
    queryClient.setQueryData(['alertRule', f.uid], {
      ...old,
      version: 6,
      etag: '6',
      spec: { ...old.spec, queries: [{ ref: 'A', lang: 'promql', text: 'rate(x[9m])' }, B] },
    });
    const r = await renderDialog(f, { view: 'resync', queryClient });
    expect(await within(r.dialog).findByText('Rule · v7 (from board v42)')).toBeInTheDocument();
    await waitFor(() => {
      expect(texts(preview)).toContain('rate(x[5m])');
    });
    expect(texts(preview)).not.toContain('rate(x[9m])');
  });
});

describe('board saved before confirm (r1 #1)', () => {
  it('re-confirms over the new diff; the second confirm saves it', async () => {
    const f = await fixture();
    const preview = vi.spyOn(f.api, 'previewAlertRule');
    const r = await renderDialog(f, { view: 'resync' });
    await within(r.dialog).findByText('After · v8');
    await f.saveBoard([{ ref: 'A', lang: 'promql', text: 'rate(x[2m])' }, B]);
    await r.user.click(confirmOf(r.dialog));
    expect(
      await within(r.dialog).findByText('The panel or the rule changed. Check again.'),
    ).toBeInTheDocument();
    expect(r.dialog.querySelector('[data-ref="A"] ins')?.textContent).toBe('2m');
    await waitFor(() => {
      expect(texts(preview)).toContain('rate(x[2m])');
    });
    expect((await f.api.getAlertRule(f.uid)).version).toBe(7);
    await r.user.click(confirmOf(r.dialog));
    await waitFor(() => {
      expect(r.onClose).toHaveBeenCalled();
    });
    const saved = await f.api.getAlertRule(f.uid);
    expect([saved.version, saved.spec.queries[0]?.text]).toEqual([8, 'rate(x[2m])']);
  });
});

describe('concurrent condition change (r2 #1)', () => {
  it('re-confirms with the new condition; nothing is re-synced until then', async () => {
    const f = await fixture();
    const r = await renderDialog(f, { view: 'resync' });
    await within(r.dialog).findByText('After · v8');
    const cur = await f.api.getAlertRule(f.uid);
    await f.api.saveAlertRule(f.uid, cur.etag, {
      ...cur.spec,
      condition: { ...cur.spec.condition, value: 2 },
    });
    await r.user.click(confirmOf(r.dialog));
    expect(
      await within(r.dialog).findByText('The panel or the rule changed. Check again.'),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(within(r.dialog).getAllByText(/> 2\b/).length).toBeGreaterThanOrEqual(2);
    });
    const mid = await f.api.getAlertRule(f.uid);
    expect([mid.version, mid.spec.queries[0]?.text]).toEqual([8, 'rate(x[5m])']);
    await r.user.click(confirmOf(r.dialog));
    await waitFor(() => {
      expect(r.onClose).toHaveBeenCalled();
    });
    const saved = await f.api.getAlertRule(f.uid);
    expect([saved.version, saved.spec.queries[0]?.text]).toEqual([9, 'rate(x[1m])']);
  });
});

describe('refusals (T16-036 AC 7)', () => {
  it('no board.read: says so, no Confirm', async () => {
    const f = await fixture();
    vi.spyOn(f.api, 'getAlertRuleLinkDrift').mockRejectedValue(
      new ForbiddenError('board.read', { board: f.board }),
    );
    const r = await renderDialog(f, { view: 'resync' });
    expect(
      await within(r.dialog).findByText('You need read access to this board'),
    ).toBeInTheDocument();
    expect(within(r.dialog).queryByRole('button', { name: /^Re-sync to v/ })).toBeNull();
  });

  it('not found', async () => {
    const f = await fixture();
    vi.spyOn(f.api, 'getAlertRuleLinkDrift').mockRejectedValue(
      new ApiError('notFound', 'alert rule link not found'),
    );
    const r = await renderDialog(f);
    expect(await within(r.dialog).findByText('No longer available')).toBeInTheDocument();
  });

  it('unverified: saved by a newer version', async () => {
    const f = await fixture();
    const real = f.api.getAlertRuleLinkDrift.bind(f.api);
    vi.spyOn(f.api, 'getAlertRuleLinkDrift').mockImplementation(async (...a) => {
      const d = await real(...a);
      return { ...d, link: { board: d.link.board, panel: d.link.panel, state: 'unverified' } };
    });
    const r = await renderDialog(f);
    expect(
      await within(r.dialog).findByText('Saved by a newer version. Try later.'),
    ).toBeInTheDocument();
  });

  it.each([
    [
      new ForbiddenError('alert.rule.write', { owner_team: 'payments' }),
      'You need edit access to this rule',
    ],
    [new ApiError('scopeDenied', 'scope'), 'Your data scope does not cover these queries'],
    [new RuleManagedError(), 'Managed from its source'],
    [
      new ApiError('invalid', 'invalid', {
        fields: [{ pointer: '/queries/0/text', messageKey: 'rule.resync.var.unbound' }],
      }),
      'The panel’s query uses a variable this rule doesn’t bind',
    ],
  ])('a refused confirm: %s', async (err, text) => {
    const f = await fixture();
    vi.spyOn(f.api, 'resyncAlertRuleLink').mockRejectedValue(err);
    const r = await renderDialog(f, { view: 'resync' });
    await within(r.dialog).findByText('After · v8');
    await r.user.click(confirmOf(r.dialog));
    expect(await within(r.dialog).findByText(text)).toBeInTheDocument();
    expect(r.onClose).not.toHaveBeenCalled();
  });

  it('a lost confirm: Try again reads the pair again (here in sync)', async () => {
    const f = await fixture();
    vi.spyOn(f.api, 'resyncAlertRuleLink').mockRejectedValue(
      new ApiError('network', 'the BFF could not be reached'),
    );
    const r = await renderDialog(f, { view: 'resync' });
    await within(r.dialog).findByText('After · v8');
    await r.user.click(confirmOf(r.dialog));
    expect(await within(r.dialog).findByText('Couldn’t re-sync.')).toBeInTheDocument();
    await f.saveBoard([A5, B]);
    await r.user.click(within(r.dialog).getByRole('button', { name: 'Try again' }));
    expect(await within(r.dialog).findByText('Already in sync')).toBeInTheDocument();
  });
});

describe('re-sync figures (#673 §4.6; ALR-096 AC 3)', () => {
  it('resync figures', async () => {
    const L: RuleQuery = { ref: 'A', lang: 'logql', text: 'sum(rate({app="x"}[1m]))' };
    const f = await fixture({ rule: [A5], panel: [A5], refs: ['A'], next: [L] });
    const chunks = vi.spyOn(f.api, 'backtestChunk');
    const head = await f.api.getAlertRule(f.uid);
    const drift = await f.api.getAlertRuleLinkDrift(f.uid, f.board, 'p-1');
    const r = await renderDialog(f, { view: 'resync' });
    for (const id of ['before', 'after']) {
      const card = await waitFor(() => {
        const c = r.dialog.querySelector<HTMLElement>(`[data-preview="${id}"]`);
        if (c === null) throw new Error(`no ${id} card`);
        return c;
      });
      await waitFor(() => {
        expect(within(card).getByText(/^Would have fired · \d+/)).toBeInTheDocument();
      });
    }
    const after = specPreviewDraft(resyncedSpec(head.spec, drift));
    expect(after.queries[0]?.lang).toBe('logql');
    const drafts = chunks.mock.calls.map((c) => c[0].draft);
    expect(drafts).toContainEqual(after);
    expect(drafts).toContainEqual(specPreviewDraft(head.spec));
    expect(new Set(chunks.mock.calls.map((c) => c[0].ruleUid))).toEqual(new Set([f.uid]));
  });

  it('a card says that it reads, why it failed, and retries (#814)', async () => {
    const f = await fixture({ rule: [A5], panel: [A5], refs: ['A'], next: [B] });
    const real = f.api.backtestChunk.bind(f.api);
    let mode: 'open' | 'late' | 'ok' = 'open';
    const open: ((e: Error) => void)[] = [];
    vi.spyOn(f.api, 'backtestChunk').mockImplementation((req, signal) => {
      if (mode === 'ok') return real(req, signal);
      if (mode === 'late') return Promise.reject(new ApiError('timeout', 'late'));
      return new Promise((_, reject) => {
        open.push(reject);
      });
    });
    const r = await renderDialog(f, { view: 'resync' });
    const card = await waitFor(() => {
      const c = r.dialog.querySelector<HTMLElement>('[data-preview="before"]');
      if (c === null) throw new Error('no card');
      return c;
    });
    expect(await within(card).findByText('Running the backtest…')).toBeVisible();
    expect(within(card).getByText('0 of 29')).toBeVisible();
    mode = 'late';
    for (const no of open.splice(0)) no(new ApiError('timeout', 'late'));
    expect(
      await within(card).findByText('The backtest could not run: a query took over 10 s, twice'),
    ).toBeVisible();
    mode = 'ok';
    await r.user.click(within(card).getByRole('button', { name: 'Retry' }));
    expect(await within(card).findByText(/^Would have fired · \d+/)).toBeVisible();
    expect(within(card).queryByText(/could not run/)).toBeNull();
  });
});
