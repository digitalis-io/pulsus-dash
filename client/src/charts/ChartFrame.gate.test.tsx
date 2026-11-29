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
import { beforeEach, describe, expect, it } from 'vitest';
import { StubApi } from '../api/StubApi';
import { Providers } from '../app/providers';
import type { RouterDeps } from '../app/router';
import type { FrameData, TimeWindow, VisSpec } from '../engine/api';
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
const REL = '/t/demo/x?from=now-1h&to=now&refresh=off';
const iso = (ms: number): string => new Date(ms).toISOString();

const dataOf = (w: TimeWindow): FrameData => ({
  kind: 'series',
  series: [
    { key: K1, labels: {}, timestamps: new Float64Array([w.toMs]), values: new Float64Array([1]) },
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

function Chart({ title, loading }: { title: string; loading: Flag }) {
  const { window: w } = useTimeContext();
  const data = useMemo(() => dataOf(w), [w]);
  const fetching = useSyncExternalStore(loading.subscribe, loading.get);
  // Renders again when the test bumps it.
  useSyncExternalStore(respec.subscribe, respec.get);
  // A new object on every render, as a panel's run makes it.
  const spec: VisSpec = { kind: 'line', title, unit: { kind: 'none' } };
  return <ChartFrame spec={spec} data={data} fetching={fetching} />;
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
});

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
});
