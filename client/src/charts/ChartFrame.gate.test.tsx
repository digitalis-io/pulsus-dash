/**
 * The board's refresh follow through `ChartFrame` (ADR-0048): under a `FollowGate`, a chart whose
 * answer is in waits while another chart still loads its own, and both get their data in one task
 * when the last answer is in, so their glides start in one animation frame. A window change of
 * another kind ends a chart's wait. An equal spec (a new object with the same fields, as a panel's
 * run makes on every load) is not sent again: a new spec is a layout input that drops the hover and
 * a held follow.
 */
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { useMemo, useSyncExternalStore } from 'react';
import { createMemoryRouter, RouterProvider, type DataRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { Providers } from '../app/providers';
import type { RouterDeps } from '../app/router';
import type { FrameData, FrameSummary, TimeWindow, VisSpec } from '../engine/api';
import { ChartEngineContext } from '../engine/index';
import { createClock, type Clock } from '../state/clock';
import { FollowGate, FollowGateContext } from '../state/followGate';
import { useTimeContext } from '../state/useTimeContext';
import { fakeEngine, type FakeEngine, type FakeFrame } from '../test/fakeEngine';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { T } from '../test/renderApp';
import { ChartFrame } from './ChartFrame';

const HOUR = 3_600_000;
const K1 = '00000000000000a1';
const K2 = '00000000000000b1';
const REL = '/t/demo/x?from=now-1h&to=now&refresh=off';
const iso = (ms: number): string => new Date(ms).toISOString();

/** Set by the test: whether the answer of a window has a second series. */
let moreIn: (w: TimeWindow) => boolean = () => false;
const dataOf = (w: TimeWindow): FrameData => ({
  kind: 'series',
  series: [
    ...(moreIn(w) ? [K1, K2] : [K1]).map((key) => ({
      key,
      labels: {},
      timestamps: new Float64Array([w.toMs]),
      values: new Float64Array([1]),
    })),
  ],
});

/** A run's `fetching`, set by the test. */
function flag() {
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
}
type Flag = ReturnType<typeof flag>;

/** Bumped by the test: the chart renders again with a new spec object of the same fields. */
const respec = flag();
/** Set by the test: the run's held data is not fresh for the view (#304 stale spans). */
const staleNow = flag();
/** Set by the test: the colour of the series in the spec of a render, by its window; and the title. */
let colourOf: (w: TimeWindow) => number | undefined = () => undefined;
const NO_SPANS: readonly TimeWindow[] = [];

function Chart({ title, loading }: { title: string; loading: Flag }) {
  const { window: w } = useTimeContext();
  const data = useMemo(() => dataOf(w), [w]);
  const fetching = useSyncExternalStore(loading.subscribe, loading.get);
  // Renders again when the test bumps it.
  useSyncExternalStore(respec.subscribe, respec.get);
  const isStale = useSyncExternalStore(staleNow.subscribe, staleNow.get);
  const stale = useMemo(
    () => (isStale ? [{ fromMs: w.fromMs, toMs: w.toMs }] : NO_SPANS),
    [isStale, w],
  );
  // A new object on every render, as a panel's run makes it.
  const colour = colourOf(w);
  const spec: VisSpec = {
    kind: 'line',
    title,
    unit: { kind: 'none' },
    ...(colour === undefined ? {} : { seriesStyle: { [K1]: { colour } } }),
  };
  return <ChartFrame spec={spec} data={data} fetching={fetching} stale={stale} />;
}

interface Rendered {
  router: DataRouter;
  a: FakeFrame;
  b: FakeFrame;
  refresh: (ms: number) => void;
}

async function renderBoard(engine: FakeEngine, la: Flag, lb: Flag): Promise<Rendered> {
  let now = T;
  const clock: Clock = createClock(() => now);
  const deps: RouterDeps = {
    api: new StubApi(),
    queryClient: new QueryClient(),
    clock,
    timeZone: 'Europe/London',
  };
  const gate = new FollowGate();
  const router = createMemoryRouter(
    [
      {
        path: '/t/:tenant/x',
        element: (
          <ChartEngineContext.Provider value={engine}>
            <FollowGateContext.Provider value={gate}>
              <Chart title="A" loading={la} />
              <Chart title="B" loading={lb} />
            </FollowGateContext.Provider>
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
    expect(engine.frames).toHaveLength(2);
  });
  const [a, b] = engine.frames;
  if (a === undefined || b === undefined) throw new Error('no frames');
  return {
    router,
    a,
    b,
    refresh: (ms) => {
      now += ms;
      act(() => {
        clock.tick();
      });
    },
  };
}

const setData = (f: FakeFrame, from: number) =>
  f.calls.slice(from).filter((c) => c.method === 'setData');

beforeEach(() => {
  installResizeObserver();
  respec.set(false);
  staleNow.set(false);
  colourOf = () => undefined;
  moreIn = () => false;
});

/** A drawn summary over the whole window, so stale spans have a plot to cover. */
function drawn(f: FakeFrame, fromMs: number, toMs: number): void {
  act(() => {
    f.emit('a11y', {
      kind: 'line',
      seriesTotal: 1,
      seriesShown: 1,
      fromMs,
      toMs,
      plot: { x: 10, y: 8, width: 600, height: 200 },
      valueAxis: null,
      thresholdLabels: [],
      eventLabels: [],
    } as unknown as FrameSummary);
  });
}
const hatches = (): number => document.querySelectorAll('[data-stale-span]').length;

describe('board follow, ChartFrame', () => {
  it('board follow glides together', async () => {
    const la = flag();
    const lb = flag();
    const { a, b, refresh } = await renderBoard(fakeEngine(), la, lb);
    const [fa, fb] = [a.calls.length, b.calls.length];
    act(() => {
      la.set(true);
      lb.set(true);
    });
    refresh(10_000);
    const next = dataOf({ fromMs: T - HOUR + 10_000, toMs: T + 10_000 });
    // A's answer is in, B's still loads: A waits.
    act(() => {
      la.set(false);
    });
    expect(setData(a, fa)).toHaveLength(0);
    // B's answer: both get their data in the same act, A's first.
    const order: string[] = [];
    const seen = [a, b].map((f) => f.calls.length);
    act(() => {
      lb.set(false);
    });
    for (const [i, f] of [a, b].entries()) {
      for (const c of f.calls.slice(seen[i])) if (c.method === 'setData') order.push(i ? 'B' : 'A');
    }
    expect(order).toEqual(['A', 'B']);
    expect(a.last('setData')).toEqual([next]);
    expect(b.last('setData')).toEqual([next]);
    expect(setData(b, fb)).toHaveLength(1);
  });

  /** What `f` was given since `from`, but for its events and its size. */
  const given = (f: FakeFrame, from: number): string[] =>
    f.calls
      .slice(from)
      .map((c) => c.method)
      .filter((m) => m === 'setSpec' || m === 'setData' || m === 'setTimeWindow');

  it('the colours of another set of series wait for its data, and go after the window that glides', async () => {
    const la = flag();
    const lb = flag();
    moreIn = (w) => w.toMs > T;
    colourOf = (w) => (w.toMs > T ? 4 : undefined);
    const { a, refresh } = await renderBoard(fakeEngine(), la, lb);
    act(() => {
      la.set(true);
      lb.set(true);
    });
    const n = a.calls.length;
    refresh(10_000);
    act(() => {
      la.set(false);
    });
    // A's answer waits for B's: what is on screen keeps its colours.
    expect(given(a, n)).toEqual([]);
    act(() => {
      lb.set(false);
    });
    expect(given(a, n)).toEqual(['setTimeWindow', 'setSpec', 'setData']);
    expect(a.last('setTimeWindow')?.[1]).toBe('follow');
    expect(a.last('setSpec')?.[0]).toMatchObject({ seriesStyle: { [K1]: { colour: 4 } } });
  });

  it('without a wait the colours go just before their data; over the data on screen at once', async () => {
    colourOf = (w) => (w.toMs > T ? 4 : undefined);
    const { router, a } = await renderBoard(fakeEngine(), flag(), flag());
    let n = a.calls.length;
    await act(() => router.navigate(`/t/demo/x?from=${iso(T)}&to=${iso(T + HOUR)}&refresh=off`));
    const got = given(a, n).filter((m) => m !== 'setTimeWindow');
    expect(got.slice(0, 2)).toEqual(['setSpec', 'setData']);
    expect(got.filter((m) => m === 'setSpec')).toHaveLength(1);
    // A person gives the series another: no new data.
    n = a.calls.length;
    colourOf = () => 6;
    act(() => {
      respec.set(true);
    });
    expect(given(a, n)).toEqual(['setSpec']);
    expect(a.last('setSpec')?.[0]).toMatchObject({ seriesStyle: { [K1]: { colour: 6 } } });
  });

  /** A person gives the series colour `n`. */
  const pick = (n: number): void => {
    colourOf = () => n;
    act(() => {
      respec.set(true);
    });
  };

  it('a colour picked while a refresh loads, or its answer waits, shows at once: the set is the same', async () => {
    const la = flag();
    const lb = flag();
    const { a, refresh } = await renderBoard(fakeEngine(), la, lb);
    act(() => {
      la.set(true);
      lb.set(true);
    });
    refresh(10_000);
    let n = a.calls.length;
    pick(4);
    expect(given(a, n)).toEqual(['setSpec']);
    expect(a.last('setSpec')?.[0]).toMatchObject({ seriesStyle: { [K1]: { colour: 4 } } });
    respec.set(false);
    // Its own answer is in and waits for B's.
    act(() => {
      la.set(false);
    });
    n = a.calls.length;
    pick(6);
    expect(given(a, n)).toEqual(['setSpec']);
    expect(a.last('setSpec')?.[0]).toMatchObject({ seriesStyle: { [K1]: { colour: 6 } } });
    n = a.calls.length;
    act(() => {
      lb.set(false);
    });
    expect(given(a, n)).toEqual(['setTimeWindow', 'setData']);
    expect(a.last('setTimeWindow')?.[1]).toBe('follow');
  });

  it('a hold that runs out leaves the old colours on the old data; an edit goes at once then', async () => {
    const la = flag();
    const lb = flag();
    moreIn = (w) => w.toMs > T;
    colourOf = (w) => (w.toMs > T ? 4 : undefined);
    const { a, refresh } = await renderBoard(fakeEngine(), la, lb);
    act(() => {
      la.set(true);
    });
    const n = a.calls.length;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      refresh(10_000);
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(given(a, n)).toEqual(['setTimeWindow', 'setData']);
      colourOf = () => 6;
      act(() => {
        respec.set(true);
      });
      expect(given(a, n)).toEqual(['setTimeWindow', 'setData', 'setSpec']);
      act(() => {
        la.set(false);
      });
      expect(given(a, n)).toEqual(['setTimeWindow', 'setData', 'setSpec', 'setData']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('board follow wait ends with a new range', async () => {
    const la = flag();
    const lb = flag();
    const { router, a, refresh } = await renderBoard(fakeEngine(), la, lb);
    act(() => {
      la.set(true);
      lb.set(true);
    });
    refresh(10_000);
    const fa = a.calls.length;
    act(() => {
      la.set(false);
    });
    // A's answer waits for B's.
    expect(setData(a, fa)).toHaveLength(0);
    // A morph to another range: A's data goes with it, without waiting for B.
    await act(() => router.navigate(`/t/demo/x?from=${iso(T)}&to=${iso(T + HOUR)}&refresh=off`));
    expect(setData(a, fa).length).toBeGreaterThanOrEqual(1);
  });

  it('equal spec not sent again', async () => {
    const { a } = await renderBoard(fakeEngine(), flag(), flag());
    const specs = () => a.calls.filter((c) => c.method === 'setSpec').length;
    const n = specs();
    // The chart renders again with a new spec object of the same fields.
    act(() => {
      respec.set(true);
    });
    expect(specs()).toBe(n);
  });

  it('no hatch during a follow', async () => {
    const la = flag();
    const lb = flag();
    const { a, b, refresh } = await renderBoard(fakeEngine(), la, lb);
    drawn(a, T - HOUR, T);
    drawn(b, T - HOUR, T);
    expect(hatches()).toBe(0);
    // A refresh: the held data is not fresh for the moved window while its answers load.
    act(() => {
      la.set(true);
      lb.set(true);
      staleNow.set(true);
    });
    refresh(10_000);
    drawn(a, T - HOUR, T);
    expect(hatches()).toBe(0);
    // A's answer is in and waits for B's: still no hatch.
    act(() => {
      la.set(false);
    });
    expect(hatches()).toBe(0);
    // B's load ends with no fresh data (a failed refresh): the stale data is hatched.
    act(() => {
      lb.set(false);
    });
    expect(hatches()).toBe(2);
  });

  it('hatch outside a follow', async () => {
    const { router, a } = await renderBoard(fakeEngine(), flag(), flag());
    drawn(a, T, T + HOUR);
    // A new range (a morph, not a follow) over held data that is not fresh: hatched at once.
    await act(() => router.navigate(`/t/demo/x?from=${iso(T)}&to=${iso(T + HOUR)}&refresh=off`));
    act(() => {
      staleNow.set(true);
    });
    expect(hatches()).toBeGreaterThanOrEqual(1);
  });
});
