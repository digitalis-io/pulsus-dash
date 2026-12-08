import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import { ApiError, type ContactPointPage } from '../../api/types';
import { ApiContext } from '../../app/providers';
import { NotificationsCard } from './RuleSideCards';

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
