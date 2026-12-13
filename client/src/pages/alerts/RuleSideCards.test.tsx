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
import { ApiError, type AlertRule, type BoardSpec, type ContactPointPage } from '../../api/types';
import { ApiContext } from '../../app/providers';
import { createClock } from '../../state/clock';
import { TimeZoneContext } from '../../state/timeZone';
import { ClockContext } from '../../state/useTimeContext';
import { panel } from '../../test/boardTestKit';
import { T } from '../../test/renderApp';
import { LinkDriftDialog } from '../board/LinkDriftDialog';
import { BoardsCard, NotificationsCard, RuleYamlCard } from './RuleSideCards';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function show(answer: Promise<ContactPointPage>, notify = true) {
  const api = new StubApi();
  vi.spyOn(api, 'listContactPoints').mockReturnValue(answer);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <ApiContext.Provider value={api}>
      <QueryClientProvider client={qc}>
        <NotificationsCard notify={notify} onNotify={() => undefined} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  );
}

const cp = (name: string, isDefault: boolean) => ({
  uid: name.toLowerCase().replace(/ /g, '-'),
  name,
  isDefault,
  isFallback: false,
  isHeartbeat: false,
  version: 1,
  updatedAt: '2026-12-02T10:00:00Z',
  integrations: [],
});

describe('Notifications card (#528 §4.2, ALR-099)', () => {
  it('names the default contact point', async () => {
    show(
      Promise.resolve({ items: [cp('Pager', false), cp('Ops webhook', true)], truncated: false }),
    );
    expect(await screen.findByText('→ Ops webhook (default contact point)')).toBeTruthy();
  });

  it('says when there is none, when it cannot tell and when it failed', async () => {
    show(Promise.resolve({ items: [cp('Pager', false)], truncated: false }));
    expect(
      await screen.findByText('No default contact point: these alerts will not notify'),
    ).toBeTruthy();
    cleanup();
    show(Promise.resolve({ items: [cp('Pager', false)], truncated: true }));
    expect(
      await screen.findByText('The default contact point could not be determined'),
    ).toBeTruthy();
    cleanup();
    show(Promise.reject(new ApiError('unavailable', 'down')));
    expect(await screen.findByText('Contact points could not be read')).toBeTruthy();
    cleanup();
    show(Promise.resolve({ items: [cp('Ops webhook', true)], truncated: false }), false);
    expect(await screen.findByText('Notifications off')).toBeTruthy();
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
