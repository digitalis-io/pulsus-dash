/**
 * The refresh follow through `ChartFrame`: a refresh (the clock anchor moved under a relative range)
 * goes to the frame as `follow`, another window change as `morph`, either as `cut` under reduced
 * motion; an equal window is not sent again, and a window and its data changed in one commit go
 * window first.
 */
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { createMemoryRouter, RouterProvider, type DataRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { Providers } from '../app/providers';
import type { RouterDeps } from '../app/router';
import type { FrameData, TimeWindow, VisSpec } from '../engine/api';
import { ChartEngineContext } from '../engine/index';
import { createClock, type Clock } from '../state/clock';
import { useTimeContext } from '../state/useTimeContext';
import { fakeEngine, type FakeEngine, type FakeFrame } from '../test/fakeEngine';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { T } from '../test/renderApp';
import { ChartFrame } from './ChartFrame';

const HOUR = 3_600_000;
const K1 = '00000000000000a1';
const LINE: VisSpec = { kind: 'line', title: 'T', unit: { kind: 'none' } };
const REL = '/t/demo/x?from=now-1h&to=now&refresh=off';
const iso = (ms: number): string => new Date(ms).toISOString();

/** One sample at the window's end: the data changes with the window, in the same render. */
const dataOf = (w: TimeWindow): FrameData => ({
  kind: 'series',
  series: [
    { key: K1, labels: {}, timestamps: new Float64Array([w.toMs]), values: new Float64Array([1]) },
  ],
});

function WindowData() {
  const { window: w } = useTimeContext();
  const data = useMemo(() => dataOf(w), [w]);
  return <ChartFrame spec={LINE} data={data} />;
}

interface Rendered {
  router: DataRouter;
  f: FakeFrame;
  /** Moves the clock by `ms` and ticks it (a refresh). */
  refresh: (ms: number) => void;
}

async function renderFrame(engine: FakeEngine): Promise<Rendered> {
  let now = T;
  const clock: Clock = createClock(() => now);
  const deps: RouterDeps = {
    api: new StubApi(),
    queryClient: new QueryClient(),
    clock,
    timeZone: 'Europe/London',
  };
  const router = createMemoryRouter(
    [
      {
        path: '/t/:tenant/x',
        element: (
          <ChartEngineContext.Provider value={engine}>
            <WindowData />
          </ChartEngineContext.Provider>
        ),
      },
    ],
    { initialEntries: [REL] },
  );
  render(
    <Providers deps={deps}>
      <RouterProvider router={router} />
    </Providers>,
  );
  await waitFor(() => {
    expect(engine.frames).toHaveLength(1);
  });
  const f = engine.frames.at(-1);
  if (f === undefined) throw new Error('no frame');
  return {
    router,
    f,
    refresh: (ms) => {
      now += ms;
      act(() => {
        clock.tick();
      });
    },
  };
}

const windows = (f: FakeFrame) => f.calls.filter((c) => c.method === 'setTimeWindow');

beforeEach(() => {
  installResizeObserver();
});

describe('refresh follow, ChartFrame', () => {
  it('follow motion', async () => {
    const { router, f, refresh } = await renderFrame(fakeEngine());
    expect(f.last('setTimeWindow')).toEqual([{ fromMs: T - HOUR, toMs: T }]);
    // A refresh: the anchor moved under the same relative range.
    refresh(10_000);
    expect(f.last('setTimeWindow')).toEqual([
      { fromMs: T - HOUR + 10_000, toMs: T + 10_000 },
      'follow',
    ]);
    // A new range morphs, also one of the same width further on.
    await act(() => router.navigate(`/t/demo/x?from=${iso(T)}&to=${iso(T + HOUR)}&refresh=off`));
    expect(f.last('setTimeWindow')).toEqual([{ fromMs: T, toMs: T + HOUR }, 'morph']);
    const n = windows(f).length;
    // A refresh of an absolute range moves nothing: no window is sent (the hover is kept).
    refresh(10_000);
    expect(windows(f)).toHaveLength(n);
  });

  it('follow window first', async () => {
    const { f, refresh } = await renderFrame(fakeEngine());
    const from = f.calls.length;
    refresh(10_000);
    const order = f.calls
      .slice(from)
      .map((c) => c.method)
      .filter((m) => m === 'setTimeWindow' || m === 'setData');
    // The window goes before the data that answers it, so the follow glides with it.
    expect(order).toEqual(['setTimeWindow', 'setData']);
  });

  it('follow reduced motion', async () => {
    vi.stubGlobal(
      'matchMedia',
      (q: string) =>
        ({
          matches: q.includes('prefers-reduced-motion: reduce'),
          media: q,
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        }) as unknown as MediaQueryList,
    );
    try {
      const { f, refresh } = await renderFrame(fakeEngine());
      refresh(10_000);
      expect(f.last('setTimeWindow')).toEqual([
        { fromMs: T - HOUR + 10_000, toMs: T + 10_000 },
        'cut',
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
