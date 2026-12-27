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
import { ApiError, type DataPanelSpec, type RangeRequest } from '../api/types';
import { Providers } from '../app/providers';
import type { RangeResult } from '../data/decode';
import { createScheduler, fixedLimits } from '../data/rangeScheduler';
import { createRangeStore, type RangeStore } from '../data/rangeStore';
import { requestTimeout } from '../data/requestTimeout';
import { createClock } from '../state/clock';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { refuseFirst } from '../test/refuseFirst';
import { scriptedLogsApi } from '../test/scriptedLogsApi';
import { logFrame, pageRows, seriesResult, streamsResult } from '../test/logFrames';
import { BoardRunProvider } from './boardRun';
import { usePanelRun, type PanelRun } from './usePanelRun';

/** The request's window ends before the panel's: the baseline's. */
const shifted = (req: unknown): boolean => (req as RangeRequest).toMs < NOW - 3_600_000;
const NOW = Date.UTC(2026, 11, 1, 12);
const busy = () => new ApiError('busy', 'too many queries');
/** Past the first wait (0.5 s and up to a fifth more). */
const SOON = { timeout: 3_000 };
/** Long before the end of a wait of 5 s. */
const AT_ONCE = { timeout: 1_500 };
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

function mount(
  api: StubApi,
  panels: readonly DataPanelSpec[],
  store?: RangeStore,
  from = 'now-1h',
  to = 'now',
) {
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
    { initialEntries: [`/t/demo/x?from=${from}&to=${to}&refresh=off`] },
  );
  const r = render(
    <Providers
      deps={{
        api,
        queryClient: new QueryClient(),
        clock: createClock(() => NOW),
        timeZone: 'UTC',
      }}
      {...(store === undefined ? {} : { rangeStore: store })}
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
    const sent = refuseFirst(api, method, 1);
    const m = mount(api, [panel('p', vis)]);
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
    const sent = refuseFirst(api, 'queryRange', 1);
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
    const sent = refuseFirst(api, 'queryRange', 1);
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
    const sent = refuseFirst(api, 'queryInstant', 1);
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

  it('a panel that left the screen gives its slot to one that is on screen', async () => {
    const api = new StubApi();
    const sent = refuseFirst(api, 'queryRange', 1, { retryAfter: '5' });
    const store = createRangeStore({
      api,
      scheduler: createScheduler(fixedLimits({ inFlight: 1, lowInFlight: 1 })),
    });
    const other = {
      ...panel('q', { kind: 'stat' }),
      query: { lang: 'promql', text: 'up' },
    } as const;
    const m = mount(api, [panel('p', { kind: 'stat' }), other], store);
    await waitFor(() => {
      expect(sent).toHaveBeenCalledTimes(1);
    });
    await pause(50);
    expect(sent).toHaveBeenCalledTimes(1);
    m.show('p', false);
    await waitFor(() => {
      expect(m.run('q')?.outcome).not.toBeNull();
    }, AT_ONCE);
    // Back on screen: sent again at once.
    m.show('p', true);
    await waitFor(() => {
      expect(m.run('p')?.outcome).not.toBeNull();
    }, AT_ONCE);
    expect(sent).toHaveBeenCalledTimes(3);
  });

  it('a value does not wait for its refused baseline', async () => {
    const api = new StubApi();
    const sent = refuseFirst(api, 'queryRange', 9, { retryAfter: '5', which: shifted });
    const m = mount(api, [panel('p', { kind: 'stat', options: { baselineOffset: '1d' } })]);
    await waitFor(() => {
      expect(m.run()?.outcome?.baseline).toBe('pending');
    }, AT_ONCE);
    expect(m.run()?.outcome?.result.kind).toBe('series');
    expect(m.run()?.error).toBeNull();
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('a refused baseline is asked for again while the value is still out', async () => {
    const api = new StubApi();
    const sent = refuseFirst(api, 'queryRange', 1, { which: shifted });
    api.queryRange = async (t, r, s) => {
      if (!shifted(r)) await new Promise((done) => setTimeout(done, 1_000));
      return (await sent(t, r, s)) as RangeResult;
    };
    const m = mount(api, [panel('p', { kind: 'stat', options: { baselineOffset: '1d' } })]);
    await waitFor(() => {
      expect(m.run()?.outcome?.baseline).toMatchObject({ kind: 'series' });
    }, SOON);
    expect(sent).toHaveBeenCalledTimes(3);
  });

  it('a comparison layer asks again', async () => {
    const api = new StubApi();
    const m = mount(api, [panel('p', { kind: 'line' })]);
    await waitFor(() => {
      expect(m.run()?.outcome).not.toBeNull();
    });
    const sent = refuseFirst(api, 'queryRange', 1);
    const layer = await m
      .run()
      ?.runAt?.({ fromMs: NOW - 7_200_000, toMs: NOW - 3_600_000 }, new AbortController().signal);
    expect(layer?.length).toBeGreaterThan(0);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it('a log frame panel that left the screen is not asked for again', async () => {
    const api = new StubApi();
    const sent = vi.spyOn(api, 'queryLogs').mockRejectedValue(busy());
    const m = mount(api, [panel('p', { kind: 'stat' }, 'logql')]);
    await waitFor(() => {
      expect(sent).toHaveBeenCalledTimes(1);
    });
    await pause(50);
    m.show('p', false);
    await pause(1_000);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("a log frame's waits do not count towards a request's time limit", async () => {
    const ms = requestTimeout.ms;
    requestTimeout.ms = 700;
    try {
      const api = new StubApi();
      const sent = vi
        .spyOn(api, 'queryLogs')
        .mockRejectedValueOnce(busy())
        .mockRejectedValueOnce(busy())
        .mockResolvedValue(seriesResult());
      const m = mount(api, [panel('p', { kind: 'stat' }, 'logql')]);
      await waitFor(() => {
        expect(m.run()?.outcome).not.toBeNull();
      }, SOON);
      expect(sent).toHaveBeenCalledTimes(3);
    } finally {
      requestTimeout.ms = ms;
    }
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

// #849: 24 h at 600 px: a line has a point every 60 s. Bars have one step per 4 px of plot when the query's
// window grows with the step, else the line's, so that no peak is lost.
it.each([
  ['line', 'rate(x[$__rate_interval])', 60_000],
  ['bars', 'rate(x[$__rate_interval])', 720_000],
  ['bars', 'up', 60_000],
  ['bars', 'rate(x[5m])', 60_000],
] as const)('%s of %s: the step asked for', async (kind, text, stepMs) => {
  const api = new StubApi();
  const sent = vi.spyOn(api, 'queryRange');
  const p = { ...panel('p', { kind }), query: { lang: 'promql', text } } as const;
  const m = mount(api, [p], undefined, 'now-24h');
  await waitFor(() => {
    expect(sent).toHaveBeenCalled();
  });
  expect(sent.mock.calls[0]?.[1].stepMs).toBe(stepMs);
  expect(m.run()?.stepMs).toBe(stepMs);
});

// #857: whether the window is one up to now comes from the page's range, and stays with the answer.
it.each([
  ['a window up to now', 'now-1h', 'now', true],
  ['a window that ended before', '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.007Z', false],
  [
    'a fixed one that ended just now',
    '2026-12-01T11:00:00.000Z',
    '2026-12-01T11:59:58.993Z',
    false,
  ],
])('%s: the answer has the time its last point was read for', async (_n, from, to, live) => {
  const api = new StubApi();
  const sent = vi.spyOn(api, 'queryRange');
  const m = mount(api, [panel('p', { kind: 'stateTimeline' })], undefined, from, to);
  await waitFor(() => {
    expect(m.run()?.outcome).not.toBeNull();
  });
  const r = m.run()?.outcome?.result;
  const end = sent.mock.calls[0]?.[1].toMs;
  expect(end).toBeGreaterThan(0);
  expect(r?.kind === 'series' ? r.asOfMs : null).toBe(live ? end : undefined);
});
