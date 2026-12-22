/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryHash } from '../../alerts/links/hash';
import type { AlertRuleSpec } from '../../alerts/spec';
import { StubApi } from '../../api/StubApi';
import { emptyDraft, type RuleDraft } from '../../alerts/draft';
import {
  ApiError,
  type AlertRule,
  type BoardSpec,
  type Destination,
  type RoutingDestinations,
  type RoutingDestinationsRequest,
} from '../../api/types';
import { ApiContext } from '../../app/providers';
import { createQueryClient } from '../../app/queryClient';
import { createClock } from '../../state/clock';
import { TimeZoneContext } from '../../state/timeZone';
import { ClockContext } from '../../state/useTimeContext';
import { panel } from '../../test/boardTestKit';
import { T } from '../../test/renderApp';
import { comeBack, to } from '../../test/routingKit';
import { LinkDriftDialog } from '../board/LinkDriftDialog';
import { BoardsCard, NotificationsCard, RuleYamlCard } from './RuleSideCards';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** The card of a rule, answering with `answer`, over the current route `/t/demo/alerts/rules/r1`. */
function show(
  answer: (req: RoutingDestinationsRequest) => Partial<RoutingDestinations> | Promise<never>,
  over: Partial<RuleDraft> = {},
  uid: string | null = 'r1',
  newTab = false,
) {
  const api = new StubApi();
  const ask = vi.spyOn(api, 'routingDestinations').mockImplementation(async (req) => ({
    version: 9,
    routedVersion: 9,
    draft: false,
    scope: 'all',
    routes: [],
    labels: [],
    moved: 0,
    mayMove: 0,
    nobody: 0,
    rules: [],
    ...(await answer(req)),
  }));
  const qc = createQueryClient();
  const draft = {
    ...emptyDraft('demo', 'demo', ''),
    title: 'Checkout errors',
    severity: 'SEV1' as const,
    ...over,
  };
  const card = (d: RuleDraft) => (
    <NotificationsCard
      draft={d}
      uid={uid ?? undefined}
      newTab={newTab}
      onNotify={() => undefined}
    />
  );
  const router = createMemoryRouter(
    [{ path: '/t/:tenant/alerts/rules/:uid', element: card(draft) }],
    {
      initialEntries: ['/t/demo/alerts/rules/r1'],
    },
  );
  render(
    <ApiContext.Provider value={api}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  );
  return ask;
}

const goes =
  (now: Destination[], depends: string[] = []) =>
  () => ({
    rules: [{ uid: 'r1', title: 'Checkout errors', labels: {}, depends, now }],
  });
const lines = async (): Promise<string[]> => {
  await waitFor(() => {
    expect(document.querySelector('[data-tone="muted"]')?.textContent ?? '').not.toContain('…');
  });
  return [...document.querySelectorAll('[data-tone]')].map(
    (x) => `${x.getAttribute('data-tone') ?? ''}: ${x.textContent}`,
  );
};
const search = (link: HTMLElement) =>
  new URL(link.getAttribute('href') ?? '', 'http://localhost').searchParams;

describe('Notifications card: where a rule goes (#764 §4.6, ALR-071, acceptance 2)', () => {
  it('asks again when the user comes back from fixing it in another tab (review r2 #1)', async () => {
    let now = to(null, { nobody: 'no_default' });
    const ask = show(() => goes([now])(), {}, 'r1', true);
    expect((await lines()).join()).toContain('there is no default contact point');
    now = to('ops');
    comeBack();
    await waitFor(() => {
      expect(ask).toHaveBeenCalledTimes(2);
    });
    await waitFor(async () => {
      expect((await lines()).join()).toContain('→ Ops webhook');
    });
    expect((await lines()).join()).not.toContain('nobody');
  });

  it('keeps its answer when it cannot ask again (review r3)', async () => {
    let down = false;
    const ask = show(() => (down ? Promise.reject(new Error('down')) : goes([to('ops')])()));
    expect((await lines()).join()).toContain('→ Ops webhook');
    down = true;
    comeBack();
    expect(await screen.findByText(/Could not check where these alerts go/)).toBeTruthy();
    expect((await lines()).join()).toContain('→ Ops webhook');
    down = false;
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.queryByText(/Could not check where/)).toBeNull();
    });
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it('names the contact point and the route that leads there', async () => {
    const ask = show(
      goes([to('payments', { at: [0], routeId: 'rt', routeName: 'team payments' })]),
      {
        labels: [{ name: 'team', value: 'payments', fixed: false }],
      },
    );
    expect(await lines()).toEqual(['ok: → payments-oncall by route team payments']);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[0]).toEqual({
      rule: {
        uid: 'r1',
        title: 'Checkout errors',
        severity: 'SEV1',
        labels: { team: 'payments' },
      },
    });
    const link = screen.getByRole('link', { name: 'by route team payments' });
    expect(link.getAttribute('href')).toContain('/t/demo/alerts/routing?');
    expect([search(link).get('route'), search(link).get('rule')]).toEqual(['rt', 'r1']);
  });

  it('numbers a route without a name, and says when none takes it', async () => {
    show(goes([to('search', { at: [1, 0] }), to('ops')]));
    expect(await lines()).toEqual([
      'ok: → search-chat by route 2.1',
      'ok: → Ops webhook as they match no route',
    ]);
  });

  it('says what it depends on, then each place', async () => {
    show(
      goes([to('payments', { at: [0], certain: false }), to('ops', { certain: false })], ['team']),
    );
    expect(await lines()).toEqual([
      'muted: Depends on team, which the query sets',
      'ok: → payments-oncall by route 1',
      'ok: → Ops webhook if they match no route',
    ]);
    cleanup();
    show(goes([to('ops', { certain: false })], ['pulsus_rule_uid']), {}, null);
    expect((await lines())[0]).toBe('muted: Depends on this rule’s uid, known once saved');
    expect(search(screen.getByRole('link')).get('rule')).toBeNull();
  });

  it('warns when nobody is reached, with why and what to do about it', async () => {
    const pager = { at: [0], routeId: 'rt', nobody: 'no_integration' as const };
    const off = 'Pager has no enabled integration. Open Pager';
    const open = '/alerts/contact-points/pager?';
    const cases: [Destination[], string, string][] = [
      [
        [to(null, { nobody: 'no_default' })],
        'These alerts reach nobody: there is no default contact point. Add one',
        '/alerts/contact-points?',
      ],
      [
        [to(null, { at: [0], routeId: 'rt', nobody: 'missing' })],
        'These alerts reach nobody: their contact point was deleted. Choose another',
        'route=rt',
      ],
      [[to('pager', pager)], `These alerts reach nobody: ${off}`, open],
      [
        [to('pager', { ...pager, certain: false }), to('ops', { certain: false })],
        `These alerts may reach nobody: ${off}`,
        open,
      ],
      // The owner of the origin may be there; the contact point is only the fallback.
      [
        [to('pager', { ...pager, ownerOfOrigin: true })],
        `These alerts may reach nobody: ${off}`,
        open,
      ],
      // Every alert reaches someone too, through “continue”.
      [[to('pager', pager), to('ops')], `One of their routes reaches nobody: ${off}`, open],
    ];
    for (const [now, text, href] of cases) {
      show(goes(now));
      expect(await lines()).toContain(`warn: ◉ ${text}`);
      const fix = screen.getByRole('link', { name: /^(Add one|Choose another|Open Pager)$/ });
      expect(fix.getAttribute('href')).toContain(href);
      cleanup();
    }
  });

  it('says when the routing is not in use yet', async () => {
    show(() => ({ ...goes([to('ops')])(), routedVersion: 8 }));
    expect((await lines()).at(-1)).toBe('muted: Routing v9 is taking effect');
  });

  it('asks nothing with notifications off, and says when it could not check', async () => {
    const ask = show(goes([to('ops')]), { notify: false });
    expect(await screen.findByText('Notifications off')).toBeTruthy();
    expect(ask).not.toHaveBeenCalled();
    cleanup();
    let down = true;
    show(() => (down ? Promise.reject(new ApiError('unavailable', 'down')) : goes([to('ops')])()));
    expect(await screen.findByText('Could not check where these alerts go')).toBeTruthy();
    down = false;
    screen.getByRole('button', { name: 'Retry' }).click();
    expect(await screen.findByText(/→ Ops webhook/)).toBeTruthy();
  });

  it('a plain route to the owner’s fallback has its own line (#764 review r1 #14)', async () => {
    show(goes([to('ops', { at: [0], routeId: 'a', ownerOfOrigin: true }), to('ops', { at: [1] })]));
    expect(await lines()).toEqual([
      'ok: → Owner of the origin, else Ops webhook by route 1',
      'ok: → Ops webhook by route 2',
    ]);
  });

  it('in a board’s drawer its links leave the unsaved alert where it is (review r1 #6)', async () => {
    show(goes([to(null, { nobody: 'no_default' }), to('ops', { at: [0] })]), {}, 'r1', true);
    await lines();
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(2);
    for (const l of links) {
      expect(l.getAttribute('target')).toBe('_blank');
      expect(l.textContent).toContain('↗');
    }
  });
});

describe('Boards card states (#674 §4.1, §4.4; ALR-097)', () => {
  const boardSpec = (text: string): BoardSpec => ({
    title: 'Checkout',
    panels: [panel('p-1', 'Rate', text, 'line')],
    sections: [],
  });

  /** A rule linked to a stub board's p-1, the board then saved with `next` (null: unchanged). */
  async function linked(api: StubApi, next: string | null): Promise<AlertRule> {
    const b = await api.createBoard('demo', boardSpec('rate(x[5m])'));
    const q = { ref: 'A', lang: 'promql', text: 'rate(x[5m])' };
    const spec: AlertRuleSpec = {
      title: 'rate high',
      ownerTeam: 'payments',
      kind: 'threshold',
      queries: [q],
      condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
      interval: '1m',
      for: '5m',
      severity: 'SEV2',
      links: [
        {
          board: b.uid,
          panel: 'p-1',
          refs: ['A'],
          origin: true,
          source: { boardVersion: b.version, queryHash: queryHash([q], ['A']) },
        },
      ],
    };
    const r = await api.createAlertRule(spec);
    if (next !== null) await api.saveBoard('demo', b.uid, b.etag, boardSpec(next));
    return api.getAlertRule(r.uid);
  }

  function Harness(p: { readonly head: AlertRule; readonly blocked: string | null }) {
    const [open, setOpen] = useState<{ board: string; panel: string; where: string } | null>(null);
    return (
      <>
        <BoardsCard
          tenant="demo"
          spec={p.head.spec}
          head={p.head}
          blocked={p.blocked}
          busy={false}
          onPin={() => undefined}
          onDetach={() => undefined}
          onDetachAll={() => undefined}
          onCompare={() => undefined}
          onResync={(board, panelId, where) => {
            setOpen({ board, panel: panelId, where });
          }}
          notice={null}
          errorOf={() => null}
        />
        {open !== null && (
          <LinkDriftDialog
            uid={p.head.uid}
            {...open}
            view="resync"
            resyncBlocked={p.blocked}
            onResynced={() => undefined}
            onClose={() => {
              setOpen(null);
            }}
          />
        )}
      </>
    );
  }

  async function showCard(api: StubApi, head: AlertRule, blocked: string | null = null) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['session'], await api.getSession());
    const router = createMemoryRouter(
      [{ path: '*', element: <Harness head={head} blocked={blocked} /> }],
      { initialEntries: ['/t/demo/alerts/rules/x?from=now-1h&to=now&refresh=off'] },
    );
    render(
      <ApiContext.Provider value={api}>
        <QueryClientProvider client={qc}>
          <ClockContext.Provider value={createClock(() => T)}>
            <TimeZoneContext.Provider value="UTC">
              <RouterProvider router={router} />
            </TimeZoneContext.Provider>
          </ClockContext.Provider>
        </QueryClientProvider>
      </ApiContext.Provider>,
    );
    return userEvent.setup();
  }

  it('drifted: the server state and its actions', async () => {
    const api = new StubApi();
    await showCard(api, await linked(api, 'rate(x[1m])'));
    const row = await waitFor(() => {
      const r = document.querySelector<HTMLElement>('[data-link-row="0"]');
      if (r === null) throw new Error('no row');
      return r;
    });
    expect(row).toHaveTextContent('≠ Panel query changed since this alert was created');
    expect(within(row).getByRole('button', { name: /Compare/ })).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: /Re-sync…/ })).toBeInTheDocument();
  });

  it('unlinked: the reason, no actions', async () => {
    const api = new StubApi();
    const head = await linked(api, null);
    const board = head.spec.links?.[0]?.board ?? '';
    const b = await api.getBoard('demo', board);
    await api.deleteBoard('demo', board, b.etag);
    await showCard(api, await api.getAlertRule(head.uid));
    const row = await screen.findByText('Unlinked · board deleted');
    expect(within(row.closest('li') ?? row).queryByRole('button', { name: /Compare/ })).toBeNull();
  });

  it('unverified: the client compare', async () => {
    const api = new StubApi();
    const head = await linked(api, 'rate(x[1m])');
    const link = head.linkStatus[0];
    if (link === undefined) throw new Error('no link');
    await showCard(api, {
      ...head,
      linkStatus: [{ board: link.board, panel: link.panel, state: 'unverified' }],
    });
    expect(await screen.findByText('≠ Different query')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Compare/ })).toBeNull();
  });

  it('blocked: Compare and Re-sync… open, Confirm is disabled with the reason', async () => {
    const api = new StubApi();
    const user = await showCard(
      api,
      await linked(api, 'rate(x[1m])'),
      'Save or discard your changes first',
    );
    await user.click(await screen.findByRole('button', { name: /Re-sync…/ }));
    const dialog = await screen.findByRole('dialog', { name: /^Re-sync · / });
    const confirm = await within(dialog).findByRole('button', { name: /^Re-sync to v/ });
    expect(confirm).toBeDisabled();
    expect(dialog).toHaveTextContent('Save or discard your changes first');
  });
});

describe('Rule as YAML card (#672 §4.3, ALR-103)', () => {
  it('Rule as YAML card', async () => {
    const cases = JSON.parse(
      readFileSync(
        join(process.cwd(), '..', 'wire', 'fixtures', 'alert-rule-yaml', 'cases.json'),
        'utf8',
      ),
    ) as readonly {
      name: string;
      uid: string;
      folder: string;
      spec: AlertRuleSpec;
      yaml: string;
    }[];
    const c = cases.find((x) => x.name === 'linked');
    if (c === undefined) throw new Error('no linked case');
    const head: AlertRule = {
      uid: c.uid,
      title: c.spec.title,
      kind: c.spec.kind,
      severity: c.spec.severity,
      version: 3,
      updatedAt: '2026-12-02T10:00:00Z',
      updatedBy: { kind: 'local', name: 'Local user' },
      links: { count: 1 },
      paused: false,
      etag: '3',
      schemaVersion: 1,
      spec: c.spec,
      linkStatus: [],
      folder: c.folder,
    };
    const user = userEvent.setup();
    const writeText = vi.fn<(s: string) => Promise<void>>(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const { rerender } = render(<RuleYamlCard head={head} />);
    const pre = document.querySelector('pre');
    expect(pre?.textContent).toBe(c.yaml);
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith(c.yaml);
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    rerender(<RuleYamlCard head={null} />);
    expect(screen.getByText('Save the rule to see it as YAML')).toBeInTheDocument();
    expect(document.querySelector('pre')).toBeNull();
  });
});
