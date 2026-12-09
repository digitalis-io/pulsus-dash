/**
 * Promote thresholds to alerts (#527 §4.3, ALR-090): watch steps start unchecked, one keyed
 * `rules/batch`, and a lost answer retried with the same key makes the rules once.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { StubApi } from '../../api/StubApi';
import type { DataPanelSpec } from '../../api/types';
import type { PanelSource } from '../../alerts/fromPanel';
import { ApiContext } from '../../app/providers';
import { T } from '../../test/renderApp';
import { PromoteThresholdsDialog } from './PromoteThresholdsDialog';

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('pulsus-dash.alerts.ownerTeam', 'payments');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const CPU: DataPanelSpec = {
  id: 'p-3',
  title: 'CPU',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  query: { lang: 'promql', text: 'avg(cpu_percent)' },
  vis: {
    kind: 'line',
    unit: { id: 'percent' },
    thresholds: {
      direction: 'above',
      steps: [
        { value: 80, state: 'watch', label: '' },
        { value: 95, state: 'failing', label: '' },
      ],
    },
  },
};

const SRC: PanelSource = {
  board: { uid: 'b-1', title: 'Hosts', version: 3 },
  panel: CPU,
  stepMs: 15_000,
  vars: new Map(),
  filters: [],
};

async function renderDialog(api: StubApi) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(['session'], await api.getSession());
  const onClose = vi.fn();
  const element = (
    <PromoteThresholdsDialog
      src={SRC}
      tenant="demo"
      onClose={onClose}
      clocks={{ mono: () => 1_000, wall: () => T }}
    />
  );
  const router = createMemoryRouter([{ path: '*', element }], {
    initialEntries: ['/t/demo/board/b-1'],
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ApiContext.Provider value={api}>
        <RouterProvider router={router} />
      </ApiContext.Provider>
    </QueryClientProvider>,
  );
  const dialog = await screen.findByRole('dialog', { name: 'Promote thresholds to alerts' });
  return { dialog, onClose, user: userEvent.setup() };
}

describe('promote (ALR-090)', () => {
  it('only the failing step checked; a lost batch retried with its key makes one rule', async () => {
    const api = new StubApi();
    const real = api.createAlertRules.bind(api);
    const batch = vi.spyOn(api, 'createAlertRules').mockImplementationOnce(async (specs, key) => {
      await real(specs, key);
      throw new TypeError('Failed to fetch');
    });
    const { dialog, onClose, user } = await renderDialog(api);
    const rows = within(dialog).getAllByRole('checkbox');
    expect(rows.map((r) => (r as HTMLInputElement).checked)).toEqual([false, true]);
    expect(dialog).toHaveTextContent('CPU · failing above 95 %');
    expect(dialog).toHaveTextContent('SEV1');
    await user.click(within(dialog).getByRole('button', { name: 'Create alerts (1)' }));
    await user.click(await within(dialog).findByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(onClose).toHaveBeenCalled();
    });
    expect(batch).toHaveBeenCalledTimes(2);
    expect(batch.mock.calls[1]).toEqual(batch.mock.calls[0]);
    const page = await api.listAlertRules({});
    expect(page.items.map((r) => [r.title, r.severity])).toEqual([
      ['CPU · failing above 95 %', 'SEV1'],
    ]);
  });

  it('nothing checked: Confirm says so and is off', async () => {
    const api = new StubApi();
    const { dialog, user } = await renderDialog(api);
    await user.click(within(dialog).getAllByRole('checkbox')[1] as HTMLElement);
    expect(
      within(dialog).getByRole('button', { name: 'Choose at least one threshold' }),
    ).toBeDisabled();
  });
});
