import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PreviewFiringChoice, RuleMeta } from '../../alerts/notificationPreview';
import { StubApi } from '../../api/StubApi';
import type {
  AlertNotificationPreview,
  AlertRule,
  PreviewDraft,
  PreviewIntegration,
} from '../../api/types';
import { ApiContext } from '../../app/providers';
import { TimeZoneContext } from '../../state/timeZone';
import NotificationPreviewDrawer from './NotificationPreviewDrawer';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const meta: RuleMeta = {
  ownerTeam: 'payments',
  title: 'checkout 5xx',
  severity: 'SEV2',
  labels: {},
  annotations: {},
  notify: true,
};
const draft: PreviewDraft = {
  kind: 'threshold',
  queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
  condition: { ref: 'A' },
  interval: '1m',
};
const firing: PreviewFiringChoice = {
  kind: 'backtest',
  labels: { instance: 'a' },
  startMs: 1000,
  endMs: null,
};

function entry(over: Partial<PreviewIntegration>): PreviewIntegration {
  return {
    uid: 'w1',
    kind: 'webhook',
    status: 'rendered',
    reason: null,
    sent: false,
    withheld: 0,
    members: null,
    fallback: null,
    stored: null,
    errors: [],
    kept: 1,
    truncated: 0,
    size: 2,
    sha256: null,
    payload: { kind: 'webhook', raw: '{}' },
    ...over,
  };
}

function preview(integrations: PreviewIntegration[], renderedAt = 0): AlertNotificationPreview {
  return {
    renderedAt,
    identity: 'saved',
    notify: true,
    source: 'backtest',
    status: 'firing',
    alerts: 1,
    policyVersion: 1,
    groupIdPlaceholder: false,
    truncated: false,
    targets: [
      { routeId: 'r', routePath: ['r'], contactPoint: { uid: 'p', name: 'P' }, integrations },
    ],
  };
}

function tree(
  api: StubApi,
  qc: QueryClient,
  head: AlertRule | null,
  dirty: boolean,
  firings: PreviewFiringChoice[],
) {
  return (
    <ApiContext.Provider value={api}>
      <QueryClientProvider client={qc}>
        <TimeZoneContext.Provider value="UTC">
          <NotificationPreviewDrawer
            head={head}
            dirty={dirty}
            draft={draft}
            meta={meta}
            backtest={firings}
            onClose={() => undefined}
          />
        </TimeZoneContext.Provider>
      </QueryClientProvider>
    </ApiContext.Provider>
  );
}

function show(
  api: StubApi,
  head: AlertRule | null,
  dirty = false,
  firings: PreviewFiringChoice[] = [firing],
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const r = render(tree(api, qc, head, dirty, firings));
  return (next: PreviewFiringChoice[]) => {
    r.rerender(tree(api, qc, head, dirty, next));
  };
}

const head = { uid: 'checkout-5xx' } as AlertRule;

describe('NotificationPreviewDrawer (#709 §4.3)', () => {
  it('drawer shows errors', async () => {
    const api = new StubApi();
    vi.spyOn(api, 'previewNotification').mockResolvedValue(
      preview([
        entry({
          uid: 'e1',
          kind: 'email',
          fallback: 'exec',
          payload: null,
          errors: [
            {
              template: 'text',
              code: 'exec',
              line: 1,
              col: 12,
              message: 'template execution failed',
            },
          ],
        }),
      ]),
    );
    show(api, head);
    expect(await screen.findByText('text · exec · 1:12 · template execution failed')).toBeTruthy();
  });

  it('drawer past mode', async () => {
    const api = new StubApi();
    const spy = vi.spyOn(api, 'previewNotification').mockResolvedValue(preview([entry({})]));
    vi.spyOn(api, 'listAlertNotifications').mockResolvedValue({
      rule: { uid: 'checkout-5xx', title: 'checkout 5xx', paused: false, deleted: false },
      items: [
        {
          job: 'job-1',
          at: 5000,
          instance: '00',
          sentAs: 'firing',
          alertState: 'firing',
          reason: 'first',
          contactPoint: { uid: 'p', name: 'P', deleted: false },
          integration: { uid: 's1', kind: 'slack' },
          routeId: 'r',
          outcome: 'delivered',
          attempts: 1,
          truncated: 0,
        },
      ],
    });
    show(api, head, true);
    await userEvent.click(screen.getByRole('radio', { name: 'Past' }));
    await waitFor(() => {
      expect(spy).toHaveBeenLastCalledWith(
        { rule: { uid: 'checkout-5xx' }, firing: { job: 'job-1' } },
        expect.anything(),
      );
    });
    expect(
      screen.getByText(
        "Uses this notification's alerts as they were sent, rendered with the current templates. Unsaved rule edits apply to backtested firings.",
      ),
    ).toBeTruthy();
    const sendTo = screen.getAllByText('Send to')[0]?.closest('[data-disabled]');
    expect(sendTo).not.toBeNull();
  });

  it('drawer deferred card', async () => {
    const api = new StubApi();
    vi.spyOn(api, 'previewNotification')
      .mockResolvedValueOnce(preview([entry({ uid: 'w3', status: 'deferred', payload: null })]))
      .mockResolvedValueOnce(preview([entry({ uid: 'w3' })], Date.UTC(2026, 0, 1, 0, 31, 5)));
    show(api, head);
    await userEvent.click(await screen.findByRole('button', { name: 'Load' }));
    expect(await screen.findByText('Rendered separately at 00:31:05')).toBeTruthy();
  });

  // Review r1 #3: a loaded deferred entry belongs to its preview's request.
  it('drawer drops a loaded deferred entry when the firing changes', async () => {
    const api = new StubApi();
    const other: PreviewFiringChoice = {
      kind: 'backtest',
      labels: { instance: 'b' },
      startMs: 2000,
      endMs: null,
    };
    vi.spyOn(api, 'previewNotification')
      .mockResolvedValueOnce(preview([entry({ uid: 'w3', status: 'deferred', payload: null })]))
      .mockResolvedValueOnce(
        preview(
          [entry({ uid: 'w3', payload: { kind: 'webhook', raw: '{"old":1}' } })],
          Date.UTC(2026, 0, 1, 0, 31, 5),
        ),
      )
      .mockResolvedValueOnce(preview([entry({ uid: 'w3', status: 'deferred', payload: null })]));
    const change = show(api, head);
    await userEvent.click(await screen.findByRole('button', { name: 'Load' }));
    expect(await screen.findByText('Rendered separately at 00:31:05')).toBeTruthy();
    change([other]);
    expect(await screen.findByRole('button', { name: 'Load' })).toBeTruthy();
    expect(screen.queryByText('Rendered separately at 00:31:05')).toBeNull();
    expect(screen.queryByText(/"old"/)).toBeNull();
  });

  it('drawer ignores a deferred load that answers after the firing changed', async () => {
    const api = new StubApi();
    const other: PreviewFiringChoice = {
      kind: 'backtest',
      labels: { instance: 'b' },
      startMs: 2000,
      endMs: null,
    };
    let answer: (v: AlertNotificationPreview) => void = () => undefined;
    const late = new Promise<AlertNotificationPreview>((resolve) => {
      answer = resolve;
    });
    vi.spyOn(api, 'previewNotification')
      .mockResolvedValueOnce(preview([entry({ uid: 'w3', status: 'deferred', payload: null })]))
      .mockReturnValueOnce(late)
      .mockResolvedValueOnce(preview([entry({ uid: 'w3', status: 'deferred', payload: null })]));
    const change = show(api, head);
    await userEvent.click(await screen.findByRole('button', { name: 'Load' }));
    change([other]);
    await waitFor(() => {
      expect(api.previewNotification).toHaveBeenCalledTimes(3);
    });
    answer(
      preview(
        [entry({ uid: 'w3', payload: { kind: 'webhook', raw: '{"old":1}' } })],
        Date.UTC(2026, 0, 1, 0, 31, 5),
      ),
    );
    expect(await screen.findByRole('button', { name: 'Load' })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('Rendered separately at 00:31:05')).toBeNull();
    expect(screen.queryByText(/"old"/)).toBeNull();
  });

  // Review r1 #4: no request, no stale preview.
  it('drawer clears the preview when no firing is left', async () => {
    const api = new StubApi();
    vi.spyOn(api, 'previewNotification').mockResolvedValue(
      preview([entry({ uid: 'w1', payload: { kind: 'webhook', raw: '{"shown":1}' } })]),
    );
    const change = show(api, head);
    expect(await screen.findByText(/"shown"/)).toBeTruthy();
    change([]);
    await waitFor(() => {
      expect(screen.queryByText(/"shown"/)).toBeNull();
    });
    expect(screen.queryByText('Updating…')).toBeNull();
    expect(screen.getByText('The backtest has no firing to preview yet')).toBeTruthy();
  });
});
