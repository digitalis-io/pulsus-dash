/**
 * #819 (ADR-0087), part of `unit:comparison-layers`: the 3D view's day and week layers have the level of
 * detail of the data in front of them. `leveled` picks a level by a request's length, as PulsusDB does.
 */
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { ApiError, type DataPanelSpec } from '../api/types';
import { Providers } from '../app/providers';
import type { ComparisonLayer, SeriesFrame } from '../data/frames';
import { REFUSED_MS, createRangeStore } from '../data/rangeStore';
import { promql } from '../editor/lang/promql/promql';
import { useExploreRun } from '../explore/useExploreRun';
import { createClock } from '../state/clock';
import { useTimeContext } from '../state/useTimeContext';
import { installResizeObserver } from '../test/fakeResizeObserver';
import {
  DEFAULT_ROLLUPS,
  fn,
  leveled,
  scriptedRange,
  type Answer,
  type RangeCall,
} from '../test/rangeApi';
import type { ExploreResult } from '../vis/autovis';
import { useComparisonLayers } from '../vis/useComparisonLayers';
import { promGrid, sampleWidthPx } from '../data/step';
import { BoardRunProvider } from './boardRun';
import { usePanelRun } from './usePanelRun';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 12, 7);
const TEXT = 'up';

type Surface = 'a board' | 'Explore';

interface Shown {
  readonly result: ExploreResult | null;
  readonly layers: readonly ComparisonLayer[];
  readonly error: unknown;
  readonly store: string | null;
}

const PANEL: DataPanelSpec = {
  id: 'p',
  title: 'p',
  grid: { x: 0, y: 0, w: 6, h: 6 },
  query: { lang: 'promql', text: TEXT },
  vis: { kind: 'line' },
};

function useBoardRun(widthPx: number, enabled: boolean) {
  return usePanelRun({ tenant: 'demo', panel: PANEL, text: TEXT, enabled, widthPx });
}

function useExplore(widthPx: number) {
  const { window, anchorMs, refreshEpoch } = useTimeContext();
  const run = useExploreRun({
    tenant: 'demo',
    q: TEXT,
    inputs: {
      lang: promql,
      degraded: false,
      stepMs: promGrid(window.fromMs, window.toMs, sampleWidthPx(widthPx))?.stepMs ?? null,
      rate: true,
    },
    widthPx,
    window,
    anchorMs,
    epoch: refreshEpoch,
  });
  return { ...run, outcome: run.shown };
}

/** One series on `surface` over `from` until now; `view3d(true)` shows its layers. */
function mount(
  surface: Surface,
  from: string,
  widthPx: number,
  answer: (c: RangeCall) => Answer | null,
) {
  installResizeObserver();
  const stub = new StubApi();
  const api = scriptedRange();
  api.auto = answer;
  vi.spyOn(stub, 'queryRange').mockImplementation((t, r, s) => api.queryRange(t, r, s));
  let now = NOW;
  let shown: Shown = { result: null, layers: [], error: null, store: null };
  let refreshTick: () => void = () => undefined;
  let view3d: (on: boolean) => void = () => undefined;
  let show: (on: boolean) => void = () => undefined;
  const useRun = surface === 'a board' ? useBoardRun : useExplore;
  function Run() {
    const [on, setOn] = useState(true);
    const run = useRun(widthPx, on);
    const ctx = useTimeContext();
    const [active, setActive] = useState(false);
    const result = run.outcome?.result ?? null;
    const store = 'store' in run ? run.store : null;
    const layers = useComparisonLayers(run.runAt ?? null, {
      active,
      seriesCount: result?.kind === 'series' ? result.series.length : 0,
      window: ctx.window,
      key: 'p',
      ...(run.runScope === undefined ? {} : { scope: run.runScope }),
    });
    useEffect(() => {
      refreshTick = ctx.refreshTick;
      view3d = setActive;
      shown = { result, layers, error: run.error, store };
      show = setOn;
    }, [ctx.refreshTick, result, layers, run.error, store]);
    return null;
  }
  const page = () => (
    <BoardRunProvider tenant="demo" vars={new Map()} timeReady>
      <Run />
    </BoardRunProvider>
  );
  const router = createMemoryRouter([{ path: '/t/:tenant/x', Component: page }], {
    initialEntries: [`/t/demo/x?from=now-${from}&to=now&refresh=off`],
  });
  const rangeStore = createRangeStore({ api: stub, now: () => now });
  const deps = {
    api: stub,
    queryClient: new QueryClient(),
    clock: createClock(() => now),
    timeZone: 'UTC',
    rangeStore,
  };
  const view = render(
    <Providers deps={deps}>
      <RouterProvider router={router} />
    </Providers>,
  );
  const current = (): SeriesFrame | undefined =>
    shown.result?.kind === 'series' ? shown.result.series[0] : undefined;
  const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 60)));
  /** Every request is answered and none follows. */
  const quiet = async (): Promise<void> => {
    for (let n = -1; n !== api.calls.length || api.open().length > 0;) {
      n = api.calls.length;
      await settle();
      await settle();
      await settle();
    }
  };
  return {
    api,
    current,
    layers: () => shown.layers,
    states: () => shown.layers.map((l) => l.state),
    error: () => shown.error,
    store: () => shown.store,
    show: (on: boolean) => {
      act(() => {
        show(on);
      });
    },
    /** `ms` pass without a refresh. */
    pass: (ms: number) => {
      now += ms;
      act(() => {
        rangeStore.tick();
      });
    },
    quiet,
    view3d: (on: boolean) => {
      act(() => {
        view3d(on);
      });
    },
    tick: (ms: number) => {
      now += ms;
      act(() => {
        refreshTick();
      });
    },
    ready: () =>
      waitFor(
        () => {
          expect(shown.layers.map((l) => l.state)).toEqual(['ready', 'ready']);
        },
        { timeout: 5_000 },
      ),
    unmount: view.unmount,
  };
}

const SLOW = { timeout: 8_000 };
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const distinct = (s: SeriesFrame | null | undefined): number[] => [...new Set(s?.values ?? [])];

/** `leveled`'s level for a request, as PulsusDB's documented defaults give it. */
const levelOf = (c: RangeCall): number => leveled(DEFAULT_ROLLUPS)(c).series?.[0]?.at(0) ?? 0;

describe('unit:comparison-layers: one level (#819)', () => {
  describe.each(['a board', 'Explore'] as const)('%s', (surface) => {
    it.each([
      ['1h', 632],
      ['24h', 632],
      ['24h', 1_400],
      ['7d', 632],
      ['7d', 1_400],
    ])('all layers have the level of the current data at %s, %i px', async (from, widthPx) => {
      const m = mount(surface, from, widthPx, leveled(DEFAULT_ROLLUPS, true));
      await m.quiet();
      m.view3d(true);
      await m.ready();
      const level = distinct(m.current());
      expect(level).toHaveLength(1);
      for (const l of m.layers()) expect(distinct(l.series), l.offset).toEqual(level);
      m.unmount();
    });

    it.each(['24h', '7d'])('a series that repeats every day lies on itself at %s', async (from) => {
      // The mean of each of the level's blocks: a ramp over the day.
      const m = mount(surface, from, 632, (c) => {
        const block = Math.max(1, levelOf(c)) * 1000;
        return { series: [fn({ a: '1' }, (t) => (Math.floor(t / block) * block) % DAY)] };
      });
      await m.quiet();
      m.view3d(true);
      await m.ready();
      const now = m.current();
      expect(now?.values.length).toBeGreaterThan(500);
      for (const l of m.layers()) {
        expect([...(l.series?.timestamps ?? [])], l.offset).toEqual([...(now?.timestamps ?? [])]);
        expect([...(l.series?.values ?? [])], l.offset).toEqual([...(now?.values ?? [])]);
      }
      m.unmount();
    });

    it.each([
      ['tooBroad', 'too many samples'],
      ['timeout', 'timed out'],
    ] as const)('a layer that is refused (%s) fails; the chart stays', async (kind, message) => {
      const m = mount(surface, '1h', 632, leveled(DEFAULT_ROLLUPS));
      await m.quiet();
      const before = m.current();
      m.api.auto = null;
      const n = m.api.calls.length;
      m.view3d(true);
      for (let i = 0; i < 40 && m.states().join() !== 'failed,failed'; i++) {
        await wait(20);
        for (const c of m.api.open()) c.reject(new ApiError(kind, message));
      }
      expect(m.layers().map((l) => [l.state, l.reason])).toEqual([
        ['failed', message],
        ['failed', message],
      ]);
      await wait(200);
      expect(m.error()).toBeNull();
      expect(m.current()).toBe(before);
      // One request for each layer, none for the chart.
      expect(m.api.calls).toHaveLength(n + 2);
      // While the refusal lasts, a refresh asks for the chart alone, and the notice stays.
      m.api.auto = leveled(DEFAULT_ROLLUPS);
      const sent = m.api.calls.length;
      m.tick(30_000);
      await m.quiet();
      expect(m.api.calls.slice(sent).filter((c) => c.req.toMs < NOW - DAY / 2)).toEqual([]);
      expect(m.layers().map((l) => [l.state, l.reason])).toEqual([
        ['failed', message],
        ['failed', message],
      ]);
      // The first refresh after it brings the layers.
      m.tick(REFUSED_MS);
      await m.quiet();
      await m.ready();
      expect(distinct(m.current())).toEqual([60]);
      for (const l of m.layers()) expect(distinct(l.series), l.offset).toEqual([60]);
      m.unmount();
    });

    it('a chart that is one request of its window: so are its layers, until it is not', async () => {
      // The store's length is too heavy at first; the window alone has raw samples.
      const long = (c: RangeCall): boolean => c.req.toMs - c.req.fromMs > 1.1 * HOUR;
      let heavy = true;
      const m = mount(surface, '1h', 632, (c) => {
        if (!heavy || !long(c)) return { series: [fn({ a: '1' }, () => (long(c) ? 60 : 0))] };
        c.reject(new ApiError('tooBroad', 'too many samples'));
        return null;
      });
      await m.quiet();
      expect(distinct(m.current())).toEqual([0]);
      m.view3d(true);
      await m.ready();
      const same = (level: number): void => {
        expect(distinct(m.current())).toEqual([level]);
        for (const l of m.layers()) expect(distinct(l.series), l.offset).toEqual([level]);
      };
      same(0);
      // The refusal ends on an idle page: nothing is sent, nothing changes.
      const n = m.api.calls.length;
      m.pass(REFUSED_MS + 1_000);
      await m.quiet();
      expect(m.api.calls).toHaveLength(n);
      same(0);
      // The next refresh takes all three back to the store.
      heavy = false;
      m.tick(30_000);
      await m.quiet();
      await m.ready();
      same(60);
      m.unmount();
    });
  });

  it('sends at most two requests at a time, and none again for a refresh', async () => {
    const m = mount('a board', '24h', 1_400, leveled(DEFAULT_ROLLUPS));
    await m.quiet();
    m.api.auto = null;
    const before = m.api.calls.length;
    m.view3d(true);
    let most = 0;
    for (let i = 0; i < 40 && m.layers().some((l) => l.state !== 'ready'); i++) {
      await act(() => new Promise<void>((r) => setTimeout(r, 20)));
      most = Math.max(most, m.api.open().length);
      const c = m.api.open()[0];
      if (c !== undefined) c.respond(leveled(DEFAULT_ROLLUPS)(c));
    }
    await m.ready();
    expect(most).toBeGreaterThan(0);
    expect(most).toBeLessThanOrEqual(2);
    // The day layer is in what the panel fetched ahead: only the week layer is asked for.
    const sent = m.api.calls.slice(before);
    expect(sent.every((c) => c.req.toMs < NOW - 5 * DAY)).toBe(true);
    m.api.auto = leveled(DEFAULT_ROLLUPS);
    await m.quiet();
    const after = m.api.calls.length;
    m.tick(30_000);
    await m.quiet();
    await m.ready();
    expect(m.api.calls.slice(after).filter((c) => c.req.toMs < NOW - DAY / 2)).toEqual([]);
    m.unmount();
  });

  it('a layer with too many series fails; the chart stays in the store', async () => {
    const wide = Array.from({ length: 5_000 }, (_, i) => fn({ a: String(i) }, () => 60));
    const m = mount('a board', '1h', 632, (c) =>
      c.req.toMs < NOW - 5 * DAY ? { series: wide } : leveled(DEFAULT_ROLLUPS)(c),
    );
    await m.quiet();
    expect(m.store()).toBe('held');
    m.view3d(true);
    await waitFor(() => {
      expect(m.states()).toEqual(['ready', 'failed']);
    }, SLOW);
    expect(m.layers()[1]?.reason).toBe('too much data');
    await m.quiet();
    expect(m.store()).toBe('held');
    expect(m.error()).toBeNull();
    m.unmount();
  });

  it('a layer refused with 429 is not asked for again off screen', async () => {
    const m = mount('a board', '1h', 632, leveled(DEFAULT_ROLLUPS));
    await m.quiet();
    m.api.auto = null;
    m.view3d(true);
    await waitFor(() => {
      expect(m.api.open()).toHaveLength(2);
    });
    const n = m.api.calls.length;
    for (const c of m.api.open()) c.reject(new ApiError('busy', 'too many queries'));
    m.show(false);
    await wait(1_000);
    expect(m.api.calls).toHaveLength(n);
    expect(m.states()).toEqual(['failed', 'failed']);
    m.unmount();
  });

  it('leaving 3D cancels the requests', async () => {
    const m = mount('a board', '1h', 632, leveled(DEFAULT_ROLLUPS));
    await m.quiet();
    m.api.auto = null;
    m.view3d(true);
    await waitFor(() => {
      expect(m.api.open()).toHaveLength(2);
    });
    const sent = m.api.open();
    m.view3d(false);
    await waitFor(() => {
      expect(sent.map((c) => c.signal?.aborted)).toEqual([true, true]);
    });
    expect(m.layers()).toEqual([]);
    m.unmount();
  });
});
