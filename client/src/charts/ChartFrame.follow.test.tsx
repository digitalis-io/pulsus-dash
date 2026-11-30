/**
 * The refresh follow through `ChartFrame`: a refresh (the clock anchor moved under a relative range)
 * goes to the frame as `follow`, another window change as `morph`, either as `cut` under reduced
 * motion; an equal window is not sent again, and a window and its data changed in one commit go
 * window first. A refresh of a fixed range (the refresh epoch moved, the window did not) sends the
 * same window as `follow`, and nothing under reduced motion. A refresh's window goes with its answer
 * (ADR-0055): held while the answer loads, however slow, up to the load limit; under reduced motion
 * it then cuts. The dev build names why a refresh did not glide (`data-follow-cut`).
 */
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { useMemo, useSyncExternalStore } from 'react';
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

/** The run's `fetching`, set by the test. */
const loading = (() => {
  let on = false;
  const subs = new Set<() => void>();
  return {
    get: () => on,
    set: (v: boolean) => {
      on = v;
      for (const cb of subs) cb();
    },
    subscribe: (cb: () => void) => {
      subs.add(cb);
      return () => {
        subs.delete(cb);
      };
    },
  };
})();

function WindowData() {
  const { window: w } = useTimeContext();
  const data = useMemo(() => dataOf(w), [w]);
  const fetching = useSyncExternalStore(loading.subscribe, loading.get);
  return <ChartFrame spec={LINE} data={data} fetching={fetching} />;
}

interface Rendered {
  router: DataRouter;
  f: FakeFrame;
  /** Moves the clock by `ms` and ticks it (a refresh). */
  refresh: (ms: number) => void;
  /** A refresh that moved no window: the clock's refresh epoch moves (`refreshNow`). */
  refreshInPlace: () => void;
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
    refreshInPlace: () => {
      act(() => {
        clock.refreshed();
      });
    },
  };
}

const windows = (f: FakeFrame) => f.calls.filter((c) => c.method === 'setTimeWindow');

/** The dev build's reason a refresh did not glide (`data-follow-cut` on the frame's host). */
const cutOf = (f: FakeFrame): string | undefined =>
  f.canvas.closest<HTMLElement>('[data-chart-frame]')?.dataset['followCut'];

const reducedMedia = (q: string) =>
  ({
    matches: q.includes('prefers-reduced-motion: reduce'),
    media: q,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }) as unknown as MediaQueryList;

beforeEach(() => {
  installResizeObserver();
  loading.set(false);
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
    // The clock moved under an absolute range: no window is sent (the hover is kept).
    refresh(10_000);
    expect(windows(f)).toHaveLength(n);
  });

  it('follow in place', async () => {
    const { router, f, refreshInPlace } = await renderFrame(fakeEngine());
    await act(() => router.navigate(`/t/demo/x?from=${iso(T)}&to=${iso(T + HOUR)}&refresh=off`));
    const n = windows(f).length;
    // A refresh of the fixed range: the same window again, as a follow, so its data eases in. It
    // goes with the answer (ADR-0055).
    act(() => {
      loading.set(true);
    });
    refreshInPlace();
    expect(windows(f)).toHaveLength(n);
    act(() => {
      loading.set(false);
    });
    // The same answer: it goes once the load has not started again (ADR-0055's settle).
    await waitFor(() => {
      expect(windows(f)).toHaveLength(n + 1);
    });
    expect(f.last('setTimeWindow')).toEqual([{ fromMs: T, toMs: T + HOUR }, 'follow']);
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

  it('follow waits for the answer', async () => {
    const { f, refresh } = await renderFrame(fakeEngine());
    const from = f.calls.length;
    const sent = () =>
      f.calls
        .slice(from)
        .map((c) => c.method)
        .filter((m) => m === 'setTimeWindow' || m === 'setData');
    act(() => {
      loading.set(true);
    });
    refresh(10_000);
    // The window and the data drawn while the answer loads (a placeholder) are held back.
    expect(sent()).toEqual([]);
    act(() => {
      loading.set(false);
    });
    // The window goes with its answer: the frame glides with the data (ADR-0055).
    expect(sent()).toEqual(['setTimeWindow', 'setData']);
    expect(f.last('setTimeWindow')).toEqual([
      { fromMs: T - HOUR + 10_000, toMs: T + 10_000 },
      'follow',
    ]);
    expect(f.last('setData')).toEqual([dataOf({ fromMs: T - HOUR + 10_000, toMs: T + 10_000 })]);
  });

  it('follow slow answer', async () => {
    const { f, refresh } = await renderFrame(fakeEngine());
    vi.useFakeTimers();
    try {
      const from = f.calls.length;
      const sent = () =>
        f.calls
          .slice(from)
          .map((c) => c.method)
          .filter((m) => m === 'setTimeWindow' || m === 'setData');
      act(() => {
        loading.set(true);
      });
      refresh(10_000);
      // An answer slower than the hold: still held while its load runs (ADR-0055).
      act(() => {
        vi.advanceTimersByTime(6_000);
      });
      expect(sent()).toEqual([]);
      act(() => {
        loading.set(false);
      });
      // It lands: the window and its data go together, as a follow (the chart glides).
      expect(sent()).toEqual(['setTimeWindow', 'setData']);
      expect(f.last('setTimeWindow')?.[1]).toBe('follow');
      expect(cutOf(f)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('follow load limit', async () => {
    const { f, refresh } = await renderFrame(fakeEngine());
    vi.useFakeTimers();
    try {
      const n = windows(f).length;
      act(() => {
        loading.set(true);
      });
      refresh(10_000);
      act(() => {
        vi.advanceTimersByTime(14_000);
      });
      expect(windows(f)).toHaveLength(n);
      // A load that never ends: the window goes alone at the limit, and the reason is shown (dev).
      act(() => {
        vi.advanceTimersByTime(1_500);
      });
      expect(windows(f)).toHaveLength(n + 1);
      expect(f.last('setTimeWindow')).toEqual([
        { fromMs: T - HOUR + 10_000, toMs: T + 10_000 },
        'follow',
      ]);
      expect(cutOf(f)).toBe('hold-expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('follow no load', async () => {
    const { router, f, refreshInPlace } = await renderFrame(fakeEngine());
    await act(() => router.navigate(`/t/demo/x?from=${iso(T)}&to=${iso(T + HOUR)}&refresh=off`));
    vi.useFakeTimers();
    try {
      const n = windows(f).length;
      // A fixed range's refresh with no load and no new data: the window goes after the hold.
      refreshInPlace();
      expect(windows(f)).toHaveLength(n);
      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      expect(windows(f)).toHaveLength(n + 1);
      expect(f.last('setTimeWindow')).toEqual([{ fromMs: T, toMs: T + HOUR }, 'follow']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('follow reduced motion', async () => {
    vi.stubGlobal('matchMedia', reducedMedia);
    try {
      const { router, f, refresh, refreshInPlace } = await renderFrame(fakeEngine());
      const n0 = windows(f).length;
      act(() => {
        loading.set(true);
      });
      refresh(10_000);
      // A refresh under reduced motion holds the drawn answer too (no hatch, ADR-0055) ...
      expect(windows(f)).toHaveLength(n0);
      act(() => {
        loading.set(false);
      });
      // ... then cuts to the window and its answer in one frame.
      expect(f.last('setTimeWindow')).toEqual([
        { fromMs: T - HOUR + 10_000, toMs: T + 10_000 },
        'cut',
      ]);
      expect(cutOf(f)).toBe('reduced-motion');
      // A fixed range's refresh sends no window: its data cuts in.
      await act(() => router.navigate(`/t/demo/x?from=${iso(T)}&to=${iso(T + HOUR)}&refresh=off`));
      const n = windows(f).length;
      act(() => {
        loading.set(true);
      });
      refreshInPlace();
      act(() => {
        loading.set(false);
      });
      expect(windows(f)).toHaveLength(n);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('follow cut reason', async () => {
    const { f, refresh } = await renderFrame(fakeEngine());
    act(() => {
      loading.set(true);
    });
    refresh(10_000);
    act(() => {
      loading.set(false);
    });
    // A refresh that glides with its answer: no reason.
    expect(cutOf(f)).toBeUndefined();
  });

  it('glide frames counter', async () => {
    const { f } = await renderFrame(fakeEngine());
    const host = f.canvas.closest<HTMLElement>('[data-chart-frame]');
    const glide = (fromMs: number) => ({
      cssWidth: 0,
      cssHeight: 0,
      dpr: 1,
      glide: { fromMs, toMs: fromMs + HOUR, valueAxis: null },
    });
    // Each motion frame of a glide counts (dev); a frame with no glide ends it.
    act(() => {
      f.emit('drawn', glide(T - HOUR + 1));
      f.emit('drawn', glide(T - HOUR + 2));
      f.emit('drawn', glide(T - HOUR + 3));
    });
    expect(host?.dataset['glideFrames']).toBe('3');
    act(() => {
      f.emit('drawn', { cssWidth: 0, cssHeight: 0, dpr: 1 });
      f.emit('drawn', glide(T - HOUR + 4));
    });
    // The next glide counts from 1.
    expect(host?.dataset['glideFrames']).toBe('1');
  });

  it('follow restarted load', async () => {
    const { router, f, refreshInPlace } = await renderFrame(fakeEngine());
    await act(() => router.navigate(`/t/demo/x?from=${iso(T)}&to=${iso(T + HOUR)}&refresh=off`));
    const n = windows(f).length;
    act(() => {
      loading.set(true);
    });
    refreshInPlace();
    // Refresh now cancels the refetch and runs it again: the gap is not the end of the load.
    act(() => {
      loading.set(false);
    });
    act(() => {
      loading.set(true);
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(windows(f)).toHaveLength(n);
    act(() => {
      loading.set(false);
    });
    await waitFor(() => {
      expect(windows(f)).toHaveLength(n + 1);
    });
  });
});
