/**
 * The refresh follow through `ChartFrame`: a window moved forward at the same width goes to the
 * frame as `follow`, another change as `morph`, either as `cut` under reduced motion; an equal
 * window is not sent again, and a window and its data changed in one commit go window first.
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
import { createClock } from '../state/clock';
import { useTimeContext } from '../state/useTimeContext';
import { fakeEngine, type FakeEngine, type FakeFrame } from '../test/fakeEngine';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { T } from '../test/renderApp';
import { ChartFrame } from './ChartFrame';

const HOUR = 3_600_000;
const FROM = Date.UTC(2026, 10, 19, 12);
const TO = Date.UTC(2026, 10, 19, 13);
const K1 = '00000000000000a1';
const LINE: VisSpec = { kind: 'line', title: 'T', unit: { kind: 'none' } };

const urlOf = (fromMs: number, toMs: number, extra = ''): string =>
  `/t/demo/x?from=${new Date(fromMs).toISOString()}&to=${new Date(toMs).toISOString()}&refresh=off${extra}`;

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

async function renderFrame(engine: FakeEngine): Promise<{ router: DataRouter; f: FakeFrame }> {
  const deps: RouterDeps = {
    api: new StubApi(),
    queryClient: new QueryClient(),
    clock: createClock(() => T),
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
    { initialEntries: [urlOf(FROM, TO)] },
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
  return { router, f };
}

const windows = (f: FakeFrame) => f.calls.filter((c) => c.method === 'setTimeWindow');

beforeEach(() => {
  installResizeObserver();
});

describe('refresh follow, ChartFrame', () => {
  it('follow motion', async () => {
    const { router, f } = await renderFrame(fakeEngine());
    // A refresh: the window moved forward at the same width.
    await act(() => router.navigate(urlOf(FROM + 10_000, TO + 10_000)));
    expect(f.last('setTimeWindow')).toEqual([
      { fromMs: FROM + 10_000, toMs: TO + 10_000 },
      'follow',
    ]);
    // A new width morphs.
    await act(() => router.navigate(urlOf(FROM - HOUR, TO + 10_000)));
    expect(f.last('setTimeWindow')).toEqual([{ fromMs: FROM - HOUR, toMs: TO + 10_000 }, 'morph']);
    const n = windows(f).length;
    // The same window again sends nothing (the hover is kept).
    await act(() => router.navigate(urlOf(FROM - HOUR, TO + 10_000, '&x=1')));
    expect(windows(f)).toHaveLength(n);
  });

  it('follow window first', async () => {
    const { router, f } = await renderFrame(fakeEngine());
    const from = f.calls.length;
    await act(() => router.navigate(urlOf(FROM + 10_000, TO + 10_000)));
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
      const { router, f } = await renderFrame(fakeEngine());
      await act(() => router.navigate(urlOf(FROM + 10_000, TO + 10_000)));
      expect(f.last('setTimeWindow')).toEqual([
        { fromMs: FROM + 10_000, toMs: TO + 10_000 },
        'cut',
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
