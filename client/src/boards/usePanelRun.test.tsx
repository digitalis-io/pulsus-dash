/**
 * The store-backed panel run (#304 §4.1–§4.6, Part B §4.3): pans from held data, cancellation,
 * sharing, the cap shared with every board range request, scope and lease, bypass, ranks.
 */
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider, type DataRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { ApiError } from '../api/types';
import type { DataPanelSpec, LogsRequest } from '../api/types';
import { Providers } from '../app/providers';
import type { LogsResult } from '../data/decode';
import type { FrameData } from '../data/frames';
import { createScheduler, fixedLimits, type Limits } from '../data/rangeScheduler';
import {
  LEASE_MS,
  REFUSED_MS,
  createRangeStore,
  type RangeStore,
  type StoreDeps,
} from '../data/rangeStore';
import { requestTimeout } from '../data/requestTimeout';
import { ChartEngineContext } from '../engine/index';
import { createClock } from '../state/clock';
import { useTimeContext } from '../state/useTimeContext';
import { fakeEngine } from '../test/fakeEngine';
import { installResizeObserver } from '../test/fakeResizeObserver';
import {
  DEFAULT_ROLLUPS,
  ONE_BUCKET,
  drain,
  fn,
  leveled,
  scriptedRange,
  type FnSeries,
  type RangeCall,
} from '../test/rangeApi';
import { BoardRunProvider } from './boardRun';
import { panelRunKey, panelView, sameExceptWindow, sameKey, type PanelView } from './panelRun';
import { usePanelRun, type PanelRun } from './usePanelRun';

const H = 3_600_000;
const B = 3_840_000;
const DAY = 86_400_000;
/** A bucket-aligned start in 2025 at the 15 s step. */
const K0 = 460_000;
const T0 = K0 * B;
const STUB = { epoch: 'stub', seq: 1 };
const iso = (ms: number) => new Date(ms).toISOString();
const url = (fromMs: number, toMs: number) =>
  `/t/demo/x?from=${iso(fromMs)}&to=${iso(toMs)}&refresh=off`;

const panel = (
  id: string,
  text: string,
  vis: DataPanelSpec['vis'] = { kind: 'line' },
): DataPanelSpec => ({
  id,
  title: id,
  grid: { x: 0, y: 0, w: 6, h: 6 },
  query: { lang: 'promql', text },
  vis,
});

interface Rec {
  run: PanelRun | null;
  views: PanelView[];
}

interface Mounted {
  readonly api: ReturnType<typeof scriptedRange>;
  readonly store: RangeStore;
  readonly clock: { t: number };
  readonly router: DataRouter;
  readonly recs: Map<string, Rec>;
  readonly logs: { req: LogsRequest; signal: AbortSignal | undefined }[];
  readonly inflight: () => number;
  readonly maxInflight: () => number;
  rerenderProviders(): void;
  /** Replaces a panel's vis (an editor's draft). */
  setVis(id: string, vis: DataPanelSpec['vis']): void;
  /** On screen or not (default on), as a scroll does. */
  setShown(on: boolean): void;
  go(fromMs: number, toMs: number): Promise<void>;
  /** The shell's Refresh now (`useTimeContext().refreshNow`), as a click calls it. */
  refreshNow(): void;
  /** An auto-refresh tick, `ms` after the last. */
  refreshTick(ms: number): void;
}

function mount(
  panels: readonly DataPanelSpec[],
  window: { fromMs: number; toMs: number },
  o: {
    degraded?: boolean;
    widthPx?: number;
    /** The first URL, instead of `window`'s. */
    url?: string;
    /** The store's request lengths; default one bucket per request, `null` the store's own. */
    lengths?: StoreDeps['lengths'] | null;
    /** The scheduler's caps; default the page's. */
    limits?: Limits;
  } = {},
): Mounted {
  installResizeObserver();
  const stub = new StubApi();
  const api = scriptedRange();
  let inflight = 0;
  let maxInflight = 0;
  const track = <T,>(p: Promise<T>): Promise<T> => {
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    return p.finally(() => {
      inflight--;
    });
  };
  vi.spyOn(stub, 'queryRange').mockImplementation((t, req, signal) =>
    track(api.queryRange(t, req, signal)),
  );
  const logs: { req: LogsRequest; signal: AbortSignal | undefined }[] = [];
  vi.spyOn(stub, 'queryLogs').mockImplementation((_t, req, signal) =>
    track(
      new Promise<LogsResult>((_resolve, reject) => {
        logs.push({ req, signal });
        signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      }),
    ),
  );
  // The clock (anchor and lease) a month after the windows: every right flank is in the past.
  const clock = { t: T0 + 30 * DAY };
  const lengths = o.lengths === undefined ? ONE_BUCKET : o.lengths;
  const store = createRangeStore({
    api: stub,
    scheduler: createScheduler(o.limits === undefined ? undefined : fixedLimits(o.limits)),
    now: () => clock.t,
    ...(lengths === null ? {} : { lengths }),
  });
  // The bootstrap the app always has before a board (its tenants' scope, §4.5).
  store.observeScope('demo', STUB, clock.t);
  const recs = new Map<string, Rec>();
  function Run({ p, shown }: { p: DataPanelSpec; shown: boolean }) {
    const run = usePanelRun({
      tenant: 'demo',
      panel: p,
      text: p.query?.text ?? '',
      enabled: shown,
      // 600 CSS px: 1 200 points (two per px).
      widthPx: o.widthPx ?? 600,
      ...(o.degraded === true ? { degraded: true } : {}),
    });
    const view = panelView(run, p.vis, p.id);
    let rec = recs.get(p.id);
    if (rec === undefined) {
      rec = { run: null, views: [] };
      recs.set(p.id, rec);
    }
    rec.run = run;
    if (rec.views.at(-1) !== view) rec.views.push(view);
    return <div data-run={p.id} data-store={run.store} data-view={view.kind} />;
  }
  let setPanels: (f: (ps: readonly DataPanelSpec[]) => readonly DataPanelSpec[]) => void = () =>
    undefined;
  let setShown: (on: boolean) => void = () => undefined;
  let refreshNow: () => void = () => undefined;
  let refreshTick: () => void = () => undefined;
  function Panels() {
    const [ps, set] = useState(panels);
    setPanels = set;
    const [shown, setOn] = useState(true);
    setShown = setOn;
    const time = useTimeContext();
    refreshNow = time.refreshNow;
    refreshTick = time.refreshTick;
    return ps.map((p) => <Run key={p.id} p={p} shown={shown} />);
  }
  const engine = fakeEngine();
  const router = createMemoryRouter(
    [
      {
        path: '/t/:tenant/x',
        element: (
          <ChartEngineContext.Provider value={engine}>
            <BoardRunProvider tenant="demo" vars={new Map()} timeReady>
              <Panels />
            </BoardRunProvider>
          </ChartEngineContext.Provider>
        ),
      },
    ],
    { initialEntries: [o.url ?? url(window.fromMs, window.toMs)] },
  );
  const queryClient = new QueryClient();
  let bump: () => void = () => undefined;
  function Host() {
    const [, set] = useState(0);
    bump = () => {
      set((n) => n + 1);
    };
    return (
      <Providers
        deps={{ api: stub, queryClient, clock: createClock(() => clock.t), timeZone: 'UTC' }}
        rangeStore={store}
      >
        <RouterProvider router={router} />
      </Providers>
    );
  }
  render(<Host />);
  return {
    api,
    store,
    clock,
    router,
    recs,
    logs,
    inflight: () => inflight,
    maxInflight: () => maxInflight,
    setVis: (id, vis) => {
      act(() => {
        setPanels((ps) => ps.map((p) => (p.id === id ? { ...p, vis } : p)));
      });
    },
    setShown: (on) => {
      act(() => {
        setShown(on);
      });
    },
    rerenderProviders: () => {
      act(() => {
        bump();
      });
    },
    refreshNow: () => {
      act(() => {
        refreshNow();
      });
    },
    refreshTick: (ms) => {
      clock.t += ms;
      act(() => {
        refreshTick();
      });
    },
    go: async (fromMs, toMs) => {
      await act(async () => {
        await router.navigate(url(fromMs, toMs));
      });
    },
  };
}

const meets = (c: RangeCall, fromMs: number, toMs: number) =>
  c.req.fromMs <= toMs && c.req.toMs >= fromMs;
const seriesOf = (
  v: PanelView | undefined,
): readonly { labels: Readonly<Record<string, string>> }[] =>
  v?.kind === 'frame' && v.data.kind === 'series' ? v.data.series : [];
const answer = (series: readonly FnSeries[]) => () => ({ series, scope: STUB });
const ONE = [fn({ a: '1' }, (t) => 1 + ((t / 60_000) % 60) / 10)];

describe('store-backed panel run (#304 §4.1)', () => {
  it('pan issues no query', async () => {
    const m = mount([panel('p', 'up')], { fromMs: T0, toMs: T0 + H });
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.outcome?.held).toBeDefined();
    });
    await drain();
    await waitFor(() => {
      expect(m.api.calls.filter((c) => c.req.stepMs === 15_000)).toHaveLength(3);
    });
    const before = m.api.calls.length;
    await m.go(T0 + H, T0 + 2 * H);
    // The first render after the commit holds the new window.
    const o = m.recs.get('p')?.run?.outcome;
    expect(o?.key[10]).toBe(T0 + H);
    expect(
      o?.held?.kind === 'series' ? o.held.series[0]?.timestamps[0] : undefined,
    ).toBeLessThanOrEqual(T0 + H);
    await drain();
    for (const c of m.api.calls.slice(before)) {
      expect(meets(c, T0 + H, T0 + 2 * H)).toBe(false);
      expect(c.req.priority).toBe('low');
      expect(c.req.fromMs).toBeGreaterThan(T0 + 2 * H);
    }
    expect(m.recs.get('p')?.run?.store).toBe('held');
  });

  it('a switch away from line reuses the result: no request', async () => {
    const m = mount([panel('p', 'up')], { fromMs: T0, toMs: T0 + H });
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.outcome?.held).toBeDefined();
    });
    await drain();
    const before = m.api.calls.length;
    m.setVis('p', { kind: 'heatmap' });
    await drain();
    expect(m.api.calls.slice(before)).toEqual([]);
    expect(m.recs.get('p')?.run?.outcome).not.toBeNull();
    expect(m.recs.get('p')?.run?.store).toBe('off');
  });

  it('ten changes, nine cancelled', async () => {
    const m = mount([panel('p', 'up')], { fromMs: T0, toMs: T0 + H });
    await drain();
    for (let i = 1; i < 10; i++) await m.go(T0 + i * DAY, T0 + i * DAY + H);
    await drain();
    const visible = m.api.calls.filter((c) => c.req.priority === 'high');
    // A window over a bucket's edge takes two requests: count windows, not requests.
    const of = (i: number) => visible.filter((c) => meets(c, T0 + i * DAY, T0 + i * DAY + H));
    for (let i = 0; i < 10; i++) {
      expect(of(i).length).toBeGreaterThan(0);
      for (const c of of(i)) expect(c.signal?.aborted).toBe(i < 9);
    }
    for (const c of of(9)) c.respond({ series: ONE, scope: STUB });
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.outcome?.key[10]).toBe(T0 + 9 * DAY);
    });
  });

  // #561: rapid Refresh nows on an absolute window. Each click sends one visible-run request under
  // its own refresh epoch, superseding (cancelling) the one in flight; the view ends on the last
  // click's answer, and no visible-run request follows it (the flanks do).
  it('rapid Refresh now: one visible-run request per click, the last answered, none after', async () => {
    const m = mount([panel('p', 'up')], { fromMs: T0, toMs: T0 + H });
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.outcome?.held).toBeDefined();
    });
    await drain(8);
    m.api.auto = null;
    const visibleRuns = () =>
      m.api.calls.filter(
        (c) => c.req.stepMs === 15_000 && c.req.fromMs <= T0 && c.req.toMs >= T0 + H,
      );
    const cold = visibleRuns().length;
    const N = 5;
    for (let k = 1; k <= N; k++) {
      m.refreshNow();
      await drain();
      // The click's own request is out: never coalesced into the one in flight.
      expect(visibleRuns().length - cold).toBe(k);
    }
    const runs = visibleRuns().slice(cold);
    expect(runs.slice(0, -1).map((c) => c.signal?.aborted === true)).toEqual(
      runs.slice(0, -1).map(() => true),
    );
    const last = runs.at(-1);
    expect(last?.signal?.aborted).toBe(false);
    last?.respond({ series: ONE, scope: STUB });
    // The flanks and the ladder follow; answer them all.
    m.api.auto = answer(ONE);
    await drain(8);
    expect(visibleRuns().slice(cold)).toHaveLength(N);
    expect(m.api.calls.length).toBeGreaterThan(cold + N);
    expect(m.recs.get('p')?.run?.stale).toEqual([]);
  });

  // #561 r1: Refresh now during the cold load (no data yet): the load of the previous epoch is
  // superseded too, and the view ends answered for the newest epoch, nothing left pending.
  it('Refresh now during the cold load ends answered for the newest epoch', async () => {
    const m = mount([panel('p', 'up')], { fromMs: T0, toMs: T0 + H });
    const visibleRuns = () =>
      m.api.calls.filter(
        (c) => c.req.stepMs === 15_000 && c.req.fromMs <= T0 && c.req.toMs >= T0 + H,
      );
    await waitFor(() => {
      expect(visibleRuns()).toHaveLength(1);
    });
    expect(m.recs.get('p')?.run?.outcome).toBeNull();
    for (let k = 1; k <= 2; k++) {
      m.refreshNow();
      await drain();
      expect(visibleRuns()).toHaveLength(k + 1);
    }
    const runs = visibleRuns();
    expect(runs.map((c) => c.signal?.aborted === true)).toEqual([true, true, false]);
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.outcome?.held).toBeDefined();
    });
    await drain(8);
    expect(visibleRuns()).toHaveLength(3);
    expect(m.api.open()).toEqual([]);
    expect(m.recs.get('p')?.run?.stale).toEqual([]);
  });

  it('shared across panels', async () => {
    const m = mount([panel('a', 'up'), panel('b', 'up')], { fromMs: T0, toMs: T0 + H });
    await drain();
    expect(m.api.calls.filter((c) => c.req.priority === 'high')).toHaveLength(1);
    m.api.open()[0]?.respond({ series: ONE, scope: STUB });
    await waitFor(() => {
      expect(m.recs.get('a')?.run?.outcome).not.toBeNull();
      expect(m.recs.get('b')?.run?.outcome).not.toBeNull();
    });
  });

  it('ineligible unchanged, placeholder kept', async () => {
    const m = mount(
      [
        panel('s', 'rate(x[5m] @ start())'),
        panel('g', 'up', { kind: 'barchart', options: { baselineOffset: '1d' } }),
      ],
      { fromMs: T0, toMs: T0 + H },
    );
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('s')?.run?.outcome).not.toBeNull();
      expect(m.recs.get('g')?.run?.outcome).not.toBeNull();
    });
    // Single requests over the panel's window (and the baseline's), not bucket runs.
    for (const c of m.api.calls) {
      expect([T0 + H, T0 + H - DAY]).toContain(c.req.toMs);
      expect(c.req.stepMs).toBe(15_000);
    }
    expect(m.recs.get('s')?.run?.store).toBe('off');
    const prev = m.recs.get('s')?.run?.outcome;
    m.api.auto = null;
    await m.go(T0 + DAY, T0 + DAY + H);
    expect(m.recs.get('s')?.run?.outcome).toBe(prev);
  });

  it('mixed panels share the cap', async () => {
    const m = mount(
      [
        panel('a', 'up{a="1"}'),
        panel('b', 'up{a="2"}'),
        panel('c', 'up{a="3"}'),
        panel('d', 'rate(x[5m] @ start())'),
        panel('e', 'rate(y[5m] @ start())'),
        panel('f', 'up', { kind: 'barchart', options: { baselineOffset: '1d' } }),
        panel('g', 'down', { kind: 'barchart', options: { baselineOffset: '1d' } }),
        {
          ...panel('h', 'sum(count_over_time({app="x"}[1m]))'),
          query: { lang: 'logql', text: 'sum(count_over_time({app="x"}[1m]))' },
        },
      ],
      { fromMs: T0, toMs: T0 + H },
    );
    await drain(10);
    expect(m.inflight()).toBe(6);
    expect(m.maxInflight()).toBeLessThanOrEqual(6);
  });

  it('oversized view bypasses', async () => {
    const many: FnSeries[] = Array.from({ length: 2_000 }, (_, i) => fn({ i: String(i) }, () => i));
    const m = mount([panel('p', 'up')], { fromMs: T0, toMs: T0 + 1_200 * 15_000 });
    m.api.auto = answer(many);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.store).toBe('bypass');
    });
    await waitFor(() => {
      expect(seriesOf(m.recs.get('p')?.views.at(-1))).toHaveLength(2_000);
    });
    const single = m.api.calls.filter(
      (c) => c.req.fromMs === T0 && c.req.toMs === T0 + 1_200 * 15_000,
    );
    expect(single).toHaveLength(1);
    expect(document.querySelector('[data-run="p"]')).toHaveAttribute('data-store', 'bypass');
  });
});

// #811: PulsusDB answers a longer request from a coarser level, so a chart joined from requests of
// two lengths shows two levels of detail.
describe('one level (#811)', () => {
  it('a 24 h line panel keeps one level through an auto-refresh', async () => {
    const m = mount(
      [panel('p', 'up')],
      { fromMs: 0, toMs: 0 },
      { widthPx: 632, url: '/t/demo/x?from=now-24h&to=now&refresh=off', lengths: null },
    );
    m.api.auto = leveled(DEFAULT_ROLLUPS);
    const levels = () => {
      const h = m.recs.get('p')?.run?.outcome?.result;
      return h?.kind === 'series' ? [...new Set(h.series[0]?.values)] : [];
    };
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.rank).toBe(1);
    });
    await drain();
    expect(levels()).toHaveLength(1);
    const n = m.api.calls.length;
    m.refreshTick(30_000);
    await waitFor(() => {
      expect(m.api.calls.length).toBeGreaterThan(n);
    });
    await drain(8);
    expect(m.recs.get('p')?.run?.stale).toEqual([]);
    expect(levels()).toHaveLength(1);
  });
});

describe('heavy and queued requests (#811)', () => {
  it('a query refused at the fixed length is asked for the window alone', async () => {
    const m = mount([panel('p', 'up')], { fromMs: T0, toMs: T0 + H }, { lengths: null });
    await waitFor(() => {
      expect(m.api.calls).toHaveLength(1);
    });
    m.api.calls[0]?.reject(new ApiError('tooBroad', 'too many samples'));
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(seriesOf(m.recs.get('p')?.views.at(-1))).toHaveLength(1);
    });
    expect(m.recs.get('p')?.run?.store).toBe('bypass');
    expect(m.recs.get('p')?.run?.error).toBeNull();
    // Narrowed: one request for that window, not another long one.
    await m.go(T0, T0 + H / 2);
    await drain();
    expect(m.api.calls.slice(1).map((c) => [c.req.fromMs, c.req.toMs])).toEqual([
      [T0, T0 + H],
      [T0, T0 + H / 2],
    ]);
  });

  it('a single request shown is not stale when the store takes the view back', async () => {
    const m = mount(
      [panel('p', 'up')],
      { fromMs: 0, toMs: 0 },
      { lengths: null, url: '/t/demo/x?from=now-1h&to=now&refresh=off' },
    );
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.rank).toBe(1);
    });
    await drain(8);
    // The refresh's long request is refused; the window alone is answered.
    m.api.auto = null;
    m.refreshTick(30_000);
    await waitFor(() => {
      expect(m.api.open().length).toBeGreaterThan(0);
    });
    for (const c of m.api.open()) c.reject(new ApiError('tooBroad', 'too many samples'));
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.store).toBe('bypass');
      expect(m.recs.get('p')?.run?.fetching).toBe(false);
    });
    m.clock.t += REFUSED_MS;
    act(() => {
      m.store.observeScope('demo', STUB, m.clock.t);
      m.store.tick();
    });
    await drain();
    expect(m.recs.get('p')?.run?.store).toBe('held');
    expect(m.recs.get('p')?.run?.outcome?.scope).toBeUndefined();
    expect(m.recs.get('p')?.run?.stale).toEqual([]);
  });

  it('time in the queue does not count towards the request timeout', async () => {
    requestTimeout.ms = 250;
    try {
      const m = mount(
        [panel('p', 'up')],
        { fromMs: T0, toMs: T0 + 6 * H },
        { limits: { inFlight: 1, lowInFlight: 1 } },
      );
      // One at a time, 80 ms each: six fine requests take longer than one may.
      m.api.auto = (c) => {
        setTimeout(() => {
          if (!c.settled && c.signal?.aborted !== true) c.respond({ series: ONE, scope: STUB });
        }, 80);
        return null;
      };
      await waitFor(
        () => {
          expect(m.recs.get('p')?.run?.rank).toBe(1);
        },
        { timeout: 5_000 },
      );
      expect(m.recs.get('p')?.views.map((v) => v.kind)).not.toContain('error');
    } finally {
      requestTimeout.ms = 60_000;
    }
  });
});

describe('scope and lease in the panel run (#304 §4.5)', () => {
  const both = [fn({ team: 'a' }, () => 1), fn({ team: 'b' }, () => 2)];

  it('scope narrowed in session', async () => {
    const m = mount([panel('p', 'up')], { fromMs: T0, toMs: T0 + H });
    m.api.auto = answer(both);
    await waitFor(() => {
      expect(m.api.calls.filter((c) => c.req.stepMs === 15_000)).toHaveLength(3);
    });
    await drain();
    m.api.auto = null;
    await m.go(T0 + H, T0 + 2 * H);
    expect(seriesOf(m.recs.get('p')?.views.at(-1)).map((s) => s.labels['team'])).toContain('b');
    await drain();
    const flank = m.api.open().at(-1);
    const B2 = { epoch: 'stub2', seq: 2 };
    const at = m.recs.get('p')?.views.length ?? 0;
    // Refetched under B: only team a.
    m.api.auto = () => ({ series: [both[0] as FnSeries], scope: B2 });
    await act(async () => {
      flank?.respond({ series: [both[0] as FnSeries], scope: B2 });
      await drain();
    });
    await waitFor(() => {
      expect(seriesOf(m.recs.get('p')?.views.at(-1))).toHaveLength(1);
    });
    for (const v of m.recs.get('p')?.views.slice(at + 1) ?? []) {
      expect(seriesOf(v).map((s) => s.labels['team'])).not.toContain('b');
    }
  });

  it('mounted panel after lease expiry paints nothing cached before revalidation', async () => {
    const m = mount([panel('p', 'up')], { fromMs: T0, toMs: T0 + H });
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.api.calls.filter((c) => c.req.stepMs === 15_000)).toHaveLength(3);
    });
    m.api.auto = null;
    const n = m.api.calls.length;
    m.clock.t += LEASE_MS + 1;
    act(() => {
      m.store.tick();
    });
    await drain();
    expect(m.recs.get('p')?.run?.outcome).toBeNull();
    const re = m.api.calls.slice(n).filter((c) => c.req.priority === 'high');
    expect(re).toHaveLength(1);
    re[0]?.respond({ series: ONE, scope: STUB });
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.outcome).not.toBeNull();
    });
  });

  it('a pan after lease expiry with provider rerenders paints nothing cached first', async () => {
    const m = mount([panel('p', 'up')], { fromMs: T0, toMs: T0 + H });
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.api.calls.filter((c) => c.req.stepMs === 15_000)).toHaveLength(3);
    });
    m.api.auto = null;
    m.clock.t += LEASE_MS + 1;
    // A provider rerender re-observes the bootstrap: its original receipt time, no renewal.
    m.rerenderProviders();
    m.rerenderProviders();
    expect(m.store.leaseValid('demo')).toBe(false);
    const views = m.recs.get('p')?.views.length ?? 0;
    await m.go(T0 + H, T0 + 2 * H);
    await drain();
    const after = m.recs.get('p')?.views.slice(views) ?? [];
    expect(after.every((v) => v.kind !== 'frame')).toBe(true);
    // The revalidation of the mounted window and the pan's visible run: none for the context.
    const re = m.api.open();
    expect(re.length).toBeGreaterThan(0);
    expect(re.some((c) => c.req.priority === 'high')).toBe(true);
    expect(re.every((c) => c.req.priority !== 'low')).toBe(true);
    for (const c of re) c.respond({ series: ONE, scope: STUB });
    await waitFor(() => {
      expect(m.recs.get('p')?.views.at(-1)?.kind).toBe('frame');
    });
  });
});

describe('ranks in the panel run (#304 Part B §4.3)', () => {
  const centred = (c: number, span: number) => ({ fromMs: c - span / 2, toMs: c + span / 2 });
  const frameData = (v: PanelView | undefined): FrameData | null =>
    v?.kind === 'frame' ? v.data : null;

  it('zoom-out 3× hits ladder', async () => {
    const c = T0 + 12 * H;
    const w = centred(c, 6 * H);
    const m = mount([panel('p', 'up')], w);
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.api.calls.some((x) => x.req.stepMs === 120_000)).toBe(true);
    });
    await drain(8);
    const n = m.api.calls.length;
    const z = centred(c, 18 * H);
    await m.go(z.fromMs, z.toMs);
    expect(m.recs.get('p')?.run?.rank).toBe(1);
    await drain();
    for (const x of m.api.calls.slice(n))
      expect(meets(x, z.fromMs, z.toMs) && x.req.stepMs === 60_000).toBe(false);
  });

  it('zoom-in paints rank 0', async () => {
    const c = T0 + 48 * H;
    const w = centred(c, 24 * H);
    const m = mount([panel('p', 'up')], w);
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.api.calls.some((x) => x.req.stepMs === 600_000)).toBe(true);
    });
    await drain(8);
    m.api.auto = null;
    const n = m.api.calls.length;
    const z = centred(c, 6 * H);
    await m.go(z.fromMs, z.toMs);
    const first = m.recs.get('p')?.run;
    expect(first?.rank).toBe(0);
    const d = frameData(m.recs.get('p')?.views.at(-1));
    expect(d?.kind === 'series' ? d.series[0]?.values.some(Number.isFinite) : false).toBe(true);
    await drain();
    const fine = m.api.calls
      .slice(n)
      .filter((x) => x.req.stepMs === 15_000 && x.req.priority !== 'low');
    expect(fine.length).toBeGreaterThan(0);
    // The others start as these are answered.
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.rank).toBe(1);
    });
    const last = frameData(m.recs.get('p')?.views.at(-1));
    expect(last?.kind === 'series' ? last.transition : undefined).toBe('crossfade');
  });

  it('two panels of one query share a rank 0 fill without a render loop', async () => {
    const c = T0 + 96 * H;
    const w = centred(c, 24 * H);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const m = mount([panel('a', 'up'), panel('b', 'up')], w);
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.api.calls.some((x) => x.req.stepMs === 600_000)).toBe(true);
    });
    await drain(8);
    m.api.auto = null;
    const z = centred(c, 6 * H);
    await m.go(z.fromMs, z.toMs);
    expect(m.recs.get('a')?.run?.rank).toBe(0);
    expect(m.recs.get('b')?.run?.rank).toBe(0);
    // The same outcome object on every render of a panel: no new placeholder, no loop.
    expect(m.recs.get('a')?.run?.outcome).toBe(m.recs.get('a')?.run?.outcome);
    await drain();
    expect(
      errors.mock.calls.map((x) => String(x[0])).filter((x) => x.includes('Maximum update depth')),
    ).toEqual([]);
    errors.mockRestore();
  });

  it('pan cuts', async () => {
    const m = mount([panel('p', 'up')], { fromMs: T0, toMs: T0 + H });
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.api.calls.length).toBeGreaterThanOrEqual(3);
    });
    await drain();
    await m.go(T0 + H, T0 + 2 * H);
    const d = frameData(m.recs.get('p')?.views.at(-1));
    expect(d?.kind === 'series' ? d.transition : 'none').toBeUndefined();
  });
});

describe('two PromQL points per CSS px (short peaks survive)', () => {
  const SIX = { fromMs: T0, toMs: T0 + 6 * H };
  /** The step of the series the chart was last given. */
  const drawnStep = (v: PanelView | undefined): number | null => {
    const ts = v?.kind === 'frame' && v.data.kind === 'series' ? v.data.series[0]?.timestamps : [];
    const a = ts?.[0];
    const b = ts?.[1];
    return a === undefined || b === undefined ? null : b - a;
  };
  const open = (m: Mounted, stepMs: number, w: { fromMs: number; toMs: number }) =>
    m.api.open().filter((c) => c.req.stepMs === stepMs && meets(c, w.fromMs, w.toMs));

  const answerOpen = (m: Mounted, stepMs: number, w: { fromMs: number; toMs: number }) => {
    for (const c of open(m, stepMs, w)) c.respond({ series: ONE, scope: STUB });
  };

  it('a 6 h line panel 400 px wide asks for 30 s', async () => {
    const m = mount([panel('p', 'up')], SIX, { widthPx: 400 });
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.rank).toBe(1);
    });
    expect(m.recs.get('p')?.run?.stepMs).toBe(30_000);
    // The visible pass (the prefetched zoom-out ladder is low priority).
    const visible = m.api.calls.filter(
      (c) => meets(c, SIX.fromMs, SIX.toMs) && c.req.priority !== 'low',
    );
    expect([...new Set(visible.map((c) => c.req.stepMs))]).toEqual([120_000, 30_000]);
    for (const c of visible) expect(c.req.widthPx).toBe(400);
    expect(drawnStep(m.recs.get('p')?.views.at(-1))).toBe(30_000);
  });

  it('a single-request panel sends the step it chose', async () => {
    const m = mount(
      [panel('g', 'up', { kind: 'barchart', options: { baselineOffset: '1d' } })],
      SIX,
      { widthPx: 400 },
    );
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('g')?.run?.outcome).not.toBeNull();
    });
    expect(m.api.calls).toHaveLength(2);
    for (const c of m.api.calls) {
      expect(c.req.stepMs).toBe(30_000);
      expect(c.req.widthPx).toBe(400);
    }
  });

  it('the coarse placeholder gives way to the visible step, after a range change too', async () => {
    const m = mount([panel('p', 'up')], SIX, { widthPx: 400 });
    // Cold: the coarse pass (6 h over 200 points: 120 s) paints first.
    await waitFor(() => {
      expect(open(m, 120_000, SIX).length).toBeGreaterThan(0);
    });
    answerOpen(m, 120_000, SIX);
    await waitFor(() => {
      expect(drawnStep(m.recs.get('p')?.views.at(-1))).toBe(120_000);
    });
    expect(m.recs.get('p')?.run?.rank).toBe(0);
    await waitFor(() => {
      expect(open(m, 30_000, SIX).length).toBeGreaterThan(0);
    });
    answerOpen(m, 30_000, SIX);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.rank).toBe(1);
    });
    expect(drawnStep(m.recs.get('p')?.views.at(-1))).toBe(30_000);

    // A range change to a cold window (the morph's target): the fine answer lands before the
    // coarse one; the late coarse answer must not replace it.
    const next = { fromMs: T0 + 10 * DAY, toMs: T0 + 10 * DAY + 6 * H };
    await m.go(next.fromMs, next.toMs);
    await waitFor(() => {
      expect(open(m, 120_000, next).length).toBeGreaterThan(0);
      expect(open(m, 30_000, next).length).toBeGreaterThan(0);
    });
    const late = open(m, 120_000, next);
    answerOpen(m, 30_000, next);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.rank).toBe(1);
      expect(drawnStep(m.recs.get('p')?.views.at(-1))).toBe(30_000);
    });
    for (const c of late) c.respond({ series: ONE, scope: STUB });
    await drain();
    expect(m.recs.get('p')?.run?.rank).toBe(1);
    expect(m.recs.get('p')?.run?.outcome?.key[10]).toBe(next.fromMs);
    expect(drawnStep(m.recs.get('p')?.views.at(-1))).toBe(30_000);
  });
});

// usePanelRun rank (#543, SRF-079): a line panel's topk sends rank mean on one direct request (a
// ranked run is not store-eligible); rankBy step runs through the store with no rank; the run keys
// differ by the rank.
describe('usePanelRun rank', () => {
  const W = { fromMs: T0, toMs: T0 + H };
  it('a ranked run sends rank mean, directly', async () => {
    const m = mount([panel('r', 'topk(10, x)')], W);
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('r')?.run?.outcome).not.toBeNull();
    });
    expect(m.api.calls.length).toBeGreaterThan(0);
    for (const c of m.api.calls) {
      expect(c.req.rank).toBe('mean');
      expect([c.req.fromMs, c.req.toMs]).toEqual([W.fromMs, W.toMs]);
    }
    expect(m.recs.get('r')?.run?.store).toBe('off');
  });

  it('#549: a reducing panel sends its reducer on finite samples; a line panel does not', async () => {
    const bars: DataPanelSpec = {
      ...panel('b', 'topk(3, x)'),
      vis: { kind: 'barchart', options: { reducer: 'max' } },
    };
    const m = mount([bars, panel('l', 'topk(3, y)')], W);
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('b')?.run?.outcome).not.toBeNull();
      expect(m.recs.get('l')?.run?.outcome).not.toBeNull();
    });
    const sent = (q: string) => m.api.calls.filter((c) => c.req.query === q).map((c) => c.req);
    expect(sent('topk(3, x)').length).toBeGreaterThan(0);
    for (const r of sent('topk(3, x)')) expect([r.rank, r.rankFinite]).toEqual(['max', true]);
    for (const r of sent('topk(3, y)')) expect([r.rank, r.rankFinite]).toEqual(['mean', false]);
  });

  it('#549: an explicit rankBy on a reducing panel keeps the server statistics', async () => {
    const pie: DataPanelSpec = {
      ...panel('p', 'topk(3, x)'),
      query: { lang: 'promql', text: 'topk(3, x)', rankBy: 'last' },
      vis: { kind: 'pie' },
    };
    const m = mount([pie], W);
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.outcome).not.toBeNull();
    });
    for (const c of m.api.calls) expect([c.req.rank, c.req.rankFinite]).toEqual(['last', false]);
  });

  it('rankBy step: no rank, through the store', async () => {
    const step: DataPanelSpec = {
      ...panel('s', 'topk(10, x)'),
      query: { lang: 'promql', text: 'topk(10, x)', rankBy: 'step' },
    };
    const m = mount([step], W);
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('s')?.run?.outcome).not.toBeNull();
    });
    for (const c of m.api.calls) expect(c.req.rank).toBeUndefined();
    expect(m.recs.get('s')?.run?.store).toBe('held');
  });

  it('the run keys differ by the rank', () => {
    const r = { text: 'topk(10, x)', vars: '[]' };
    const a = panelRunKey('demo', 'p', r, 'mean', 'range', 15_000, W, null);
    const b = panelRunKey('demo', 'p', r, null, 'range', 15_000, W, null);
    expect(a).toHaveLength(13);
    expect(sameKey(a, b)).toBe(false);
    expect(sameExceptWindow(a, b)).toBe(false);
    expect(a[6]).toBe('mean');
  });
});

describe('one fetch per identical request (refresh churn)', () => {
  it('two bar charts of one query and step share one range request', async () => {
    const m = mount(
      [panel('a', 'up', { kind: 'barchart' }), panel('b', 'up', { kind: 'barchart' })],
      { fromMs: T0, toMs: T0 + H },
    );
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('a')?.run?.outcome).not.toBeNull();
      expect(m.recs.get('b')?.run?.outcome).not.toBeNull();
    });
    expect(m.api.calls).toHaveLength(1);
  });

  it('two instant stats of one query share one instant request', async () => {
    const stat = { kind: 'stat', options: { queryType: 'instant' } } as const;
    const instant = vi.spyOn(StubApi.prototype, 'queryInstant');
    const m = mount([panel('a', 'up', stat), panel('b', 'up', stat)], {
      fromMs: T0,
      toMs: T0 + H,
    });
    await waitFor(() => {
      expect(m.recs.get('a')?.run?.outcome).not.toBeNull();
      expect(m.recs.get('b')?.run?.outcome).not.toBeNull();
    });
    expect(m.api.calls).toHaveLength(0);
    expect(instant).toHaveBeenCalledTimes(1);
    instant.mockRestore();
  });
});

// #551 (T22-020, T21-012): a bar chart, pie, bar gauge or histogram with queryType instant sends one
// instant query at the window's end and no range query; an instant run is not ranked (SRF-079).
describe('instant bar chart, pie, bar gauge and histogram', () => {
  const W = { fromMs: T0, toMs: T0 + H };
  for (const kind of ['barchart', 'pie', 'bargauge', 'histogram'] as const) {
    it(`an instant ${kind} sends one instant query at the window's end`, async () => {
      const instant = vi.spyOn(StubApi.prototype, 'queryInstant');
      const m = mount([panel('i', 'up', { kind, options: { queryType: 'instant' } })], W);
      m.api.auto = answer(ONE);
      await waitFor(() => {
        expect(m.recs.get('i')?.run?.outcome).not.toBeNull();
      });
      expect(instant).toHaveBeenCalledTimes(1);
      expect(instant.mock.calls[0]?.[1].atMs).toBe(W.toMs);
      expect(instant.mock.calls[0]?.[1].rangeMs).toBe(H);
      expect(m.api.calls).toHaveLength(0);
      const result = m.recs.get('i')?.run?.outcome?.result;
      expect(result?.kind === 'series' ? result.source : result?.kind).toBe('instant');
      instant.mockRestore();
    });
  }

  // #563: the window's length goes with the instant query, so `$__range` is the window.
  it('an instant bar chart of increase over $__range plans the window', async () => {
    const instant = vi.spyOn(StubApi.prototype, 'queryInstant');
    const q = 'sum by (x) (increase(m_total[$__range]))';
    const m = mount([panel('r', q, { kind: 'barchart', options: { queryType: 'instant' } })], W);
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('r')?.run?.outcome).not.toBeNull();
    });
    expect(instant).toHaveBeenCalledTimes(1);
    expect(instant.mock.calls[0]?.[1]).toMatchObject({ query: q, atMs: W.toMs, rangeMs: H });
    expect(m.recs.get('r')?.run?.outcome?.planned.query).toBe('sum by (x) (increase(m_total[1h]))');
    instant.mockRestore();
  });

  it('an instant bar chart of topk sends no rank', async () => {
    const instant = vi.spyOn(StubApi.prototype, 'queryInstant');
    const m = mount(
      [panel('t', 'topk(3, up)', { kind: 'barchart', options: { queryType: 'instant' } })],
      W,
    );
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(m.recs.get('t')?.run?.outcome).not.toBeNull();
    });
    expect(instant).toHaveBeenCalledTimes(1);
    expect(instant.mock.calls[0]?.[1]).not.toHaveProperty('rank');
    expect(m.api.calls).toHaveLength(0);
    const key = m.recs.get('t')?.run?.outcome?.key;
    expect(key?.[6]).toBeNull();
    expect(key?.[7]).toBe('instant');
    instant.mockRestore();
  });
});

// #888 A3a: "No data" is for a whole answer to what the panel asks now.
describe('partial is not empty (#888)', () => {
  const REL = `/t/demo/x?from=now-1h&to=now&refresh=off`;
  const seen = (m: Mounted, from = 0): string[] => [
    ...new Set(
      (m.recs.get('p')?.views ?? [])
        .slice(from)
        .map((v) => (v.kind === 'message' ? v.state : v.kind)),
    ),
  ];
  const count = (m: Mounted): number => m.recs.get('p')?.views.length ?? 0;
  const last = (m: Mounted): string | undefined => seen(m, count(m) - 1)[0];
  /** The bounds of a 24 h window whose newest bucket answers empty, and the rest with one series. */
  const DAY_W = { fromMs: T0, toMs: T0 + DAY };

  /** The newest part has answered, empty; the rest is out. */
  const newestIn = async (m: Mounted): Promise<void> => {
    await waitFor(() => {
      expect(m.recs.get('p')?.run?.outcome?.partial).toBe(true);
      expect(m.api.open().length).toBeGreaterThan(0);
    });
  };

  it('a cold 24 h: the newest request empty, the older ones out: Loading, then the chart', async () => {
    const m = mount([panel('p', 'up')], DAY_W, { lengths: null });
    m.api.auto = (c) => (c.req.toMs >= DAY_W.toMs ? { series: [], scope: STUB } : null);
    await newestIn(m);
    expect(seen(m)).toEqual(['loading']);
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(last(m)).toBe('frame');
    });
    expect(seen(m)).toEqual(['loading', 'frame']);
  });

  it('nothing anywhere is no data, once all of it is in', async () => {
    const m = mount([panel('p', 'up')], DAY_W, { lengths: null });
    m.api.auto = answer([]);
    await waitFor(() => {
      expect(last(m)).toBe('noData');
    });
    expect(seen(m)).toEqual(['loading', 'noData']);
  });

  it.each([
    ['a line of the store', { kind: 'line' }],
    ['a single request', { kind: 'bars' }],
  ] as const)('%s: a refresh of an empty panel says no data throughout', async (_n, vis) => {
    const m = mount([panel('p', 'up', vis)], { fromMs: 0, toMs: 0 }, { url: REL });
    m.api.auto = answer([]);
    await waitFor(() => {
      expect(last(m)).toBe('noData');
    });
    await drain(8);
    const at = count(m);
    m.api.auto = null;
    for (const ms of [30_000, 60_000]) {
      m.refreshTick(ms);
      await drain(8);
    }
    expect(m.api.open().length).toBeGreaterThan(0);
    expect(seen(m, at)).toEqual(['noData']);
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(last(m)).toBe('frame');
    });
    expect(seen(m, at)).toEqual(['noData', 'frame']);
  });

  it.each([
    ['a line of the store', { kind: 'line' }],
    ['a single request', { kind: 'bars' }],
  ] as const)(
    '%s: another range of an empty panel is Loading until its answer',
    async (_n, vis) => {
      const m = mount([panel('p', 'up', vis)], { fromMs: T0, toMs: T0 + H });
      m.api.auto = answer([]);
      await waitFor(() => {
        expect(last(m)).toBe('noData');
      });
      await drain(8);
      m.api.auto = null;
      const at = count(m);
      await m.go(T0 + 5 * DAY, T0 + 6 * DAY);
      await drain(8);
      // The first view may be the last of the range before.
      expect(last(m)).toBe('loading');
      // A tick meanwhile doesn't make the old answer one to the new range.
      m.refreshTick(30_000);
      await drain(4);
      expect(last(m)).toBe('loading');
      m.api.auto = answer([]);
      await waitFor(() => {
        expect(last(m)).toBe('noData');
      });
      expect(seen(m, at)).toEqual(['loading', 'noData']);
    },
  );

  it('data stay over an empty fill, and until an empty answer is in', async () => {
    const m = mount([panel('p', 'up', { kind: 'bars' })], { fromMs: 0, toMs: 0 }, { url: REL });
    m.api.auto = answer(ONE);
    await waitFor(() => {
      expect(last(m)).toBe('frame');
    });
    const at = count(m);
    m.api.auto = null;
    m.refreshTick(H);
    await drain(6);
    expect(seen(m, at).filter((x) => x !== 'frame')).toEqual([]);
    m.api.auto = answer([]);
    await waitFor(() => {
      expect(last(m)).toBe('noData');
    });
    expect(seen(m, at)).not.toContain('loading');
  });

  it('a load let go with only its empty newest part, then shown again: Loading', async () => {
    const m = mount([panel('p', 'up')], DAY_W, { lengths: null });
    m.api.auto = (c) => (c.req.toMs >= DAY_W.toMs ? { series: [], scope: STUB } : null);
    await newestIn(m);
    m.api.auto = null;
    m.setShown(false);
    await drain(20);
    m.setShown(true);
    await drain(20);
    expect(seen(m)).toEqual(['loading']);
    expect(m.recs.get('p')?.run?.outcome?.partial).toBe(true);
    m.api.auto = answer([]);
    await waitFor(() => {
      expect(last(m)).toBe('noData');
    });
  });
});
