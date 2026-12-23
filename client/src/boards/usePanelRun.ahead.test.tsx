/**
 * What a panel fetches ahead (the windows beside its own and the zoom-out levels, #304) changes nothing
 * on screen, so an answer of it renders no panel: each one rendered the whole panel, its chart and menus.
 */
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { Profiler } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import type { DataPanelSpec } from '../api/types';
import { Providers } from '../app/providers';
import { createRangeStore } from '../data/rangeStore';
import { createClock } from '../state/clock';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { fn, scriptedRange } from '../test/rangeApi';
import { BoardRunProvider } from './boardRun';
import { usePanelRun, type PanelRun } from './usePanelRun';

const NOW = Date.UTC(2026, 11, 1, 12, 7);
const PANEL: DataPanelSpec = {
  id: 'p',
  title: 'p',
  grid: { x: 0, y: 0, w: 6, h: 6 },
  query: { lang: 'promql', text: 'up' },
  vis: { kind: 'line' },
};
const ONE = { series: [fn({ a: '1' }, () => 1)] };

const runs = new Map<string, PanelRun>();
function Panel() {
  const run = usePanelRun({
    tenant: 'demo',
    panel: PANEL,
    text: 'up',
    enabled: true,
    widthPx: 632,
  });
  runs.set('p', run);
  return null;
}

const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

it('unit:range-store: an answer fetched ahead renders no panel', async () => {
  installResizeObserver();
  const stub = new StubApi();
  const api = scriptedRange();
  // What is on screen is answered at once; what is fetched ahead waits for the test.
  api.auto = (c) => (c.req.priority === 'low' ? null : ONE);
  vi.spyOn(stub, 'queryRange').mockImplementation((t, r, s) => api.queryRange(t, r, s));
  let renders = 0;
  const page = () => (
    <BoardRunProvider tenant="demo" vars={new Map()} timeReady>
      <Profiler
        id="p"
        onRender={() => {
          renders += 1;
        }}
      >
        <Panel />
      </Profiler>
    </BoardRunProvider>
  );
  const router = createMemoryRouter([{ path: '/t/:tenant/x', Component: page }], {
    initialEntries: ['/t/demo/x?from=now-24h&to=now&refresh=off'],
  });
  render(
    <Providers
      deps={{
        api: stub,
        queryClient: new QueryClient(),
        clock: createClock(() => NOW),
        timeZone: 'UTC',
        rangeStore: createRangeStore({ api: stub, now: () => NOW }),
      }}
    >
      <RouterProvider router={router} />
    </Providers>,
  );
  await waitFor(() => {
    expect(runs.get('p')).toMatchObject({ rank: 1, fetching: false });
    expect(api.open().length).toBeGreaterThan(0);
  });
  await pause(50);
  const before = renders;
  const shown = runs.get('p')?.outcome;
  let answers = 0;
  while (api.open().length > 0) {
    api.open()[0]?.respond(ONE);
    answers += 1;
    await pause(20);
  }
  expect(answers).toBeGreaterThan(0);
  expect(renders - before).toBe(0);
  expect(runs.get('p')?.outcome).toBe(shown);
});
