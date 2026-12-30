/**
 * Promote thresholds to alerts (#527 §4.3, ALR-090): watch steps start unchecked, one keyed
 * `rules/batch`, and a lost answer retried with the same key makes the rules once.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { StubApi } from '../../api/StubApi';
import type { DataPanelSpec } from '../../api/types';
import type { PanelSource } from '../../alerts/fromPanel';
import { ApiContext } from '../../app/providers';
import { ChartEngineContext } from '../../engine/index';
import { summaryOf } from '../../test/backtestKit';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { fakeEngine } from '../../test/fakeEngine';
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

async function renderDialog(api: StubApi, src: PanelSource = SRC) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(['session'], await api.getSession());
  const onClose = vi.fn();
  const element = (
    <PromoteThresholdsDialog
      src={src}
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

  it('a listed All: every value of the label, or only today’s (#888 A3f)', async () => {
    const src: PanelSource = {
      ...SRC,
      panel: { ...CPU, query: { lang: 'promql', text: 'avg(cpu_percent{pod=~"$pod"})' } },
      vars: new Map([['pod', { values: ['a'] }]]),
      listed: [{ name: 'pod', label: 'Pod', values: ['a'], every: true }],
    };
    const made = async (only: boolean) => {
      const api = new StubApi();
      const batch = vi.spyOn(api, 'createAlertRules');
      const { dialog, user } = await renderDialog(api, src);
      expect(dialog).toHaveTextContent('Watches every value of Pod, new ones too.');
      if (only) {
        await user.click(within(dialog).getByRole('checkbox', { name: 'Only today’s one value' }));
        expect(dialog).toHaveTextContent('Watches the one value of Pod there is now.');
      }
      await user.click(within(dialog).getByRole('button', { name: 'Create alerts (1)' }));
      await waitFor(() => {
        expect(batch).toHaveBeenCalled();
      });
      cleanup();
      return batch.mock.calls[0]?.[0].map((s) => [s.vars, s.varAll]);
    };
    expect(await made(false)).toEqual([[{ pod: [] }, { pod: '.+' }]]);
    expect(await made(true)).toEqual([[{ pod: ['a'] }, undefined]]);
  });

  it('says which text the rules watch (#888)', async () => {
    const { dialog } = await renderDialog(new StubApi(), {
      ...SRC,
      vars: new Map([['q', { values: ['web'] }]]),
      texts: [{ name: 'q', label: 'Search', text: 'web', pattern: false }],
    });
    expect(dialog).toHaveTextContent('Search: watches the text “web”.');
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

describe('promote backtest (#673 §4.4; ALR-090 AC, r1 #4)', () => {
  beforeEach(() => {
    installResizeObserver();
  });
  async function withChart(api: StubApi, panel: DataPanelSpec) {
    const engine = fakeEngine();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['session'], await api.getSession());
    const element = (
      <PromoteThresholdsDialog
        src={{ ...SRC, panel }}
        tenant="demo"
        onClose={vi.fn()}
        clocks={{ mono: () => 1_000, wall: () => T }}
      />
    );
    const router = createMemoryRouter([{ path: '*', element }], {
      initialEntries: ['/t/demo/board/b-1'],
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ApiContext.Provider value={api}>
          <ChartEngineContext.Provider value={engine}>
            <RouterProvider router={router} />
          </ChartEngineContext.Provider>
        </ApiContext.Provider>
      </QueryClientProvider>,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Promote thresholds to alerts' });
    await waitFor(() => {
      expect(engine.frames.length).toBeGreaterThan(0);
    });
    act(() => {
      engine.frames.at(-1)?.emit('a11y', summaryOf(0, 100, T - 7 * 86_400_000, T));
    });
    const lanes = () =>
      Array.from(
        dialog.querySelectorAll('[data-backtest-lanes] [data-lane-label]'),
        (e) => e.textContent,
      );
    return { dialog, lanes, user: userEvent.setup() };
  }

  it('promote lanes', async () => {
    const api = new StubApi();
    const chunks = vi.spyOn(api, 'backtestChunk');
    const a = await withChart(api, CPU);
    await waitFor(() => {
      expect(a.lanes()).toEqual(['failing above 95 %']);
    });
    const calls = chunks.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    await a.user.click(within(a.dialog).getAllByRole('checkbox')[0] as HTMLElement);
    await waitFor(() => {
      expect(a.lanes()).toEqual(['watch above 80 %', 'failing above 95 %']);
    });
    expect(chunks.mock.calls.length).toBe(calls);
    // 95 is at y 20 on 0–100 over y 10–210; 90 at y 30.
    const h95 = within(a.dialog).getByRole('slider', {
      name: 'Alert threshold: failing above 95 %',
    });
    fireEvent.pointerDown(h95, { pointerId: 1, clientY: 20, button: 0 });
    fireEvent.pointerMove(h95, { pointerId: 1, clientY: 30 });
    fireEvent.pointerUp(h95, { pointerId: 1, clientY: 30 });
    await waitFor(() => {
      expect(a.dialog).toHaveTextContent('CPU · failing above 90 %');
    });
    expect(a.dialog).toHaveTextContent('CPU · watch above 80 %');
    expect(a.lanes()).toEqual(['watch above 80 %', 'failing above 90 %']);
    cleanup();

    const states = ['watch', 'watch', 'degraded', 'degraded', 'failing', 'failing'] as const;
    const six: DataPanelSpec = {
      ...CPU,
      vis: {
        ...CPU.vis,
        thresholds: {
          direction: 'above',
          steps: states.map((state, i) => ({ value: 50 + 9 * i, state, label: '' })),
        },
      },
    };
    const b = await withChart(new StubApi(), six);
    for (const box of within(b.dialog).getAllByRole('checkbox').slice(0, 2)) {
      await b.user.click(box);
    }
    await waitFor(() => {
      expect(b.lanes()).toEqual(states.map((st, i) => `${st} above ${String(50 + 9 * i)} %`));
    });
    expect(b.dialog.textContent).not.toMatch(/\+\d/);
    expect(b.dialog.querySelector<HTMLElement>('[data-backtest-lanes]')?.style.height).toBe('72px');
  });
});
