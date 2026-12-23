/**
 * #813: a single request of a board panel that is refused because the tenant's queries are at their
 * limit (429 `busy`) is asked for again within seconds, while a panel that shows it is on screen.
 */
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { ApiError, type DataPanelSpec } from '../api/types';
import { Providers } from '../app/providers';
import { createClock } from '../state/clock';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { scriptedLogsApi } from '../test/scriptedLogsApi';
import { logFrame, pageRows, seriesResult, streamsResult } from '../test/logFrames';
import { BoardRunProvider } from './boardRun';
import { usePanelRun, type PanelRun } from './usePanelRun';

const NOW = Date.UTC(2026, 11, 1, 12);
const busy = () => new ApiError('busy', 'too many queries');
/** Past the first wait (0.5 s and up to a fifth more). */
const SOON = { timeout: 3_000 };
const pause = (ms: number) =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

const panel = (id: string, vis: DataPanelSpec['vis'], lang: 'promql' | 'logql' = 'promql') =>
  ({
    id,
    title: id,
    grid: { x: 0, y: 0, w: 6, h: 6 },
    query: { lang, text: lang === 'promql' ? 'topk(3, up)' : '{app="a"}' },
    vis,
  }) satisfies DataPanelSpec;

type Method = 'queryRange' | 'queryInstant';
/** The first `n` calls of `method` are refused; the others reach the stub. */
function refuse(api: StubApi, method: Method, n: number) {
  const real = api[method].bind(api) as (...a: unknown[]) => Promise<unknown>;
  let left = n;
  const spy = vi.spyOn(api, method) as unknown as ReturnType<typeof vi.fn>;
  spy.mockImplementation((...a: unknown[]) => (left-- > 0 ? Promise.reject(busy()) : real(...a)));
  return spy;
}

function mount(api: StubApi, panels: readonly DataPanelSpec[]) {
  installResizeObserver();
  const runs = new Map<string, PanelRun>();
  let show: (id: string, on: boolean) => void = () => undefined;
  function Run({ p, on }: { p: DataPanelSpec; on: boolean }) {
    runs.set(
      p.id,
      usePanelRun({
        tenant: 'demo',
        panel: p,
        text: p.query?.text ?? '',
        enabled: on,
        widthPx: 600,
      }),
    );
    return null;
  }
  function Panels() {
    const [off, setOff] = useState<ReadonlySet<string>>(new Set());
    show = (id, on) => {
      setOff((s) => new Set(on ? [...s].filter((x) => x !== id) : [...s, id]));
    };
    return panels.map((p) => <Run key={p.id} p={p} on={!off.has(p.id)} />);
  }
  const router = createMemoryRouter(
    [
      {
        path: '/t/:tenant/x',
        element: (
          <BoardRunProvider tenant="demo" vars={new Map()} timeReady>
            <Panels />
          </BoardRunProvider>
        ),
      },
    ],
    { initialEntries: ['/t/demo/x?from=now-1h&to=now&refresh=off'] },
  );
  const r = render(
    <Providers
      deps={{
        api,
        queryClient: new QueryClient(),
        clock: createClock(() => NOW),
        timeZone: 'UTC',
      }}
    >
      <RouterProvider router={router} />
    </Providers>,
  );
  return {
    run: (id = 'p') => runs.get(id),
    show: (id: string, on: boolean) => {
      act(() => {
        show(id, on);
      });
    },
    unmount: r.unmount,
  };
}

describe('unit:busy-retry (panels, #813)', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['a stat', 'queryRange', { kind: 'stat' }],
    ['ranked bars', 'queryRange', { kind: 'bars' }],
    ['a pie', 'queryRange', { kind: 'pie' }],
    ['an instant stat', 'queryInstant', { kind: 'stat', options: { queryType: 'instant' } }],
    ['an instant table', 'queryInstant', { kind: 'table', options: { queryType: 'instant' } }],
  ] as const)('%s shows its value without a refresh', async (_name, method, vis) => {
    const api = new StubApi();
    const sent = refuse(api, method, 1);
    const m = mount(api, [panel('p', vis as DataPanelSpec['vis'])]);
    await waitFor(() => {
      expect(sent).toHaveBeenCalledTimes(1);
    });
    await pause(50);
    // While it waits the panel is loading, not failed.
    expect(m.run()?.error).toBeNull();
    expect(m.run()?.fetching).toBe(true);
    await waitFor(() => {
      expect(m.run()?.outcome).not.toBeNull();
    }, SOON);
    expect(m.run()?.error).toBeNull();
    expect(sent).toHaveBeenCalledTimes(2);
    expect(sent.mock.calls[1]?.slice(0, 2)).toEqual(sent.mock.calls[0]?.slice(0, 2));
  });

  it('a panel that left the screen is not asked for again, and is when it returns', async () => {
    const api = new StubApi();
    const sent = refuse(api, 'queryRange', 1);
    const m = mount(api, [panel('p', { kind: 'stat' })]);
    await waitFor(() => {
      expect(sent).toHaveBeenCalledTimes(1);
    });
    await pause(50);
    expect(m.run()?.fetching).toBe(true);
    m.show('p', false);
    await pause(1_000);
    expect(sent).toHaveBeenCalledTimes(1);
    m.show('p', true);
    await waitFor(() => {
      expect(m.run()?.outcome).not.toBeNull();
    }, SOON);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('panels that share a request share its retry, while one of them is on screen', async () => {
    const api = new StubApi();
    const sent = refuse(api, 'queryRange', 1);
    const m = mount(api, [panel('p', { kind: 'stat' }), panel('q', { kind: 'stat' })]);
    await waitFor(() => {
      expect(sent).toHaveBeenCalledTimes(1);
    });
    await pause(50);
    // The one that sent it leaves; the other still shows it.
    m.show('p', false);
    await waitFor(() => {
      expect(m.run('q')?.outcome).not.toBeNull();
    }, SOON);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('a board that is left ends the wait', async () => {
    const api = new StubApi();
    const sent = refuse(api, 'queryInstant', 1);
    const m = mount(api, [panel('p', { kind: 'stat', options: { queryType: 'instant' } })]);
    await waitFor(() => {
      expect(sent).toHaveBeenCalledTimes(1);
    });
    await pause(50);
    expect(m.run()?.fetching).toBe(true);
    m.unmount();
    await pause(1_000);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it('a log frame panel asks again for its kind probe', async () => {
    const api = new StubApi();
    const sent = vi
      .spyOn(api, 'queryLogs')
      .mockRejectedValueOnce(busy())
      .mockResolvedValue(seriesResult());
    const m = mount(api, [panel('p', { kind: 'stat' }, 'logql')]);
    await waitFor(() => {
      expect(m.run()?.outcome).not.toBeNull();
    }, SOON);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('a log list panel asks again for its lines, on screen only', async () => {
    const api = new StubApi();
    const logs = scriptedLogsApi();
    api.queryLogs = (t, r, s) => logs.queryLogs(t, r, s);
    const m = mount(api, [panel('p', { kind: 'logs' }, 'logql')]);
    await waitFor(() => {
      expect(logs.calls).toHaveLength(1);
    });
    await act(() => logs.reject(0, busy()));
    expect(m.run()?.error).toBeNull();
    m.show('p', false);
    await pause(700);
    expect(logs.calls).toHaveLength(1);
    // Back on screen: asked again at once.
    m.show('p', true);
    await waitFor(() => {
      expect(logs.calls).toHaveLength(2);
    });
    await act(() => logs.reject(1, busy()));
    await waitFor(() => {
      expect(logs.calls).toHaveLength(3);
    }, SOON);
    await act(() => logs.resolve(2, streamsResult(logFrame(pageRows(0, 2)), null)));
    expect(m.run()?.stream?.state?.phase).toBe('streams');
  });
});
