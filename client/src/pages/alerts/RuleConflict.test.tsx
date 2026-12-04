/** The outcome-unknown search (#528 §4.3, review r1 #7): to the end of the cursor, or Continue. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import type { AlertRuleListItem, RulePage } from '../../api/types';
import { ApiContext } from '../../app/providers';
import { UncertainCreate } from './RuleConflict';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const NOW = Date.UTC(2026, 11, 4, 10);

const summary = (uid: string, title: string): AlertRuleListItem => ({
  uid,
  title,
  kind: 'threshold',
  severity: 'SEV2',
  version: 1,
  updatedAt: new Date(NOW).toISOString(),
  updatedBy: { kind: 'local', name: 'Local user' },
  links: { count: 0 },
  paused: false,
  state: 'normal',
  counts: { pending: 0, firing: 0, resolved: 0, nodata: 0, error: 0, paused: 0 },
});

/** Pages of recent rules titled `other`, the last holding `title` (uid r-target). */
function pages(n: number, title: string): RulePage[] {
  return Array.from({ length: n }, (_, i) => ({
    items: i === n - 1 ? [summary('r-target', title)] : [summary(`r-${String(i)}`, 'other')],
    nextCursor: i === n - 1 ? null : `c${String(i + 1)}`,
    facets: { linked: 0, standalone: 0 },
  }));
}

function show(all: RulePage[], pageLimit: number, onCreateAnyway = vi.fn()) {
  const api = new StubApi();
  const list = vi.spyOn(api, 'listAlertRules').mockImplementation((req) => {
    const i = req.cursor === undefined ? 0 : Number(req.cursor.slice(1));
    return Promise.resolve(all[i] as RulePage);
  });
  const element = (
    <ApiContext.Provider value={api}>
      <QueryClientProvider client={new QueryClient()}>
        <UncertainCreate
          title="Checkout"
          attemptAt={NOW}
          tenant="demo"
          search=""
          busy={false}
          onCreateAnyway={onCreateAnyway}
          pageLimit={pageLimit}
        />
      </QueryClientProvider>
    </ApiContext.Provider>
  );
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element }])} />);
  return { list, onCreateAnyway };
}

describe('outcome-unknown search (review r1 #7)', () => {
  it('follows the cursor to its end', async () => {
    const user = userEvent.setup();
    const { list } = show(pages(4, 'Checkout'), 50);
    await user.click(screen.getByRole('button', { name: 'Check Rules list' }));
    expect(await screen.findByRole('link', { name: 'Open Checkout' })).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(4);
  });

  it('stops at its page limit, says so, and continues', async () => {
    const user = userEvent.setup();
    const { list, onCreateAnyway } = show(pages(4, 'Checkout'), 2);
    await user.click(screen.getByRole('button', { name: 'Check Rules list' }));
    expect(await screen.findByText('Search incomplete: more rules remain to check')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open Checkout' })).toBeNull();
    expect(screen.queryByText(/No rule with this title/)).toBeNull();
    const anyway = screen.getByRole('button', { name: 'Create anyway' });
    expect(anyway.hasAttribute('disabled') || anyway.getAttribute('aria-disabled') === 'true').toBe(
      true,
    );
    await user.click(anyway);
    expect(onCreateAnyway).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('link', { name: 'Open Checkout' })).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(4);
    expect(list.mock.calls[2]?.[0].cursor).toBe('c2');
    expect(screen.getByRole('button', { name: 'Create anyway' }).hasAttribute('disabled')).toBe(
      false,
    );
  });
});
