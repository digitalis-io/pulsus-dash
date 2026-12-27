import { act, render, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { RangeRequest } from '../api/types';
import type { VisParam } from '../vis/autovis';
import { describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { Providers } from '../app/providers';
import { createScheduler } from '../data/rangeScheduler';
import { createRangeStore } from '../data/rangeStore';
import { promql } from '../editor/lang/promql/promql';
import { createClock } from '../state/clock';
import { refuseFirst } from '../test/refuseFirst';
import { DEFAULT_ROLLUPS, ONE_BUCKET, drain, fn, leveled, scriptedRange } from '../test/rangeApi';
import { exploreRunKey, refusalOf, runKind, runnable, useExploreRun } from './useExploreRun';

const W = { fromMs: 0, toMs: 3_600_000 };
/** `docOf(n)` is `n` UTF-8 bytes (Part B). */
const docOf = (n: number): string => '#' + 'a'.repeat(n - 10) + '\nup{job="';

describe('useExploreRun key', () => {
  it('U1: the key holds the raw text, the kind and the rate', () => {
    const on = exploreRunKey('demo', 'http_requests_total', 'range', true, W, 5000);
    expect(on).toEqual([
      'data',
      'explore',
      'demo',
      'http_requests_total',
      'range',
      true,
      0,
      3_600_000,
      5000,
      null,
    ]);
    const off = exploreRunKey('demo', 'http_requests_total', 'range', false, W, 5000);
    expect(off.map((v, i) => (v === on[i] ? null : i)).filter((i) => i !== null)).toEqual([5]);
  });

  it('U2: runKind', () => {
    expect(runKind('scalar(vector(1)) / 0', promql)).toBe('instant');
    expect(runKind('up', promql)).toBe('range');
    expect(runKind('  ', promql)).toBeNull();
    expect(runKind('up', null)).toBeNull();
    // Degraded (#147): without a language every non-blank text is a range query.
    expect(runKind('up', null, true)).toBe('range');
    expect(runKind('1 + 1', null, true)).toBe('range');
    expect(runKind('  ', null, true)).toBeNull();
    expect(runKind('1 + 1', promql, true)).toBe('instant');
  });

  it('U3: refusalOf', () => {
    expect(refusalOf(docOf(131_073))).toBe('queryTooLarge');
    expect(refusalOf('a'.repeat(70_000))).toBeNull();
  });

  it('U4: runnable needs the language and the step', () => {
    expect(runnable({ lang: promql, degraded: false, stepMs: 5000, rate: true })).toBe(true);
    expect(runnable({ lang: promql, degraded: false, stepMs: null, rate: true })).toBe(false);
    expect(runnable({ lang: null, degraded: false, stepMs: 5000, rate: true })).toBe(false);
    // Degraded (#147): the step is still needed, the language is not.
    expect(runnable({ lang: null, degraded: true, stepMs: 5000, rate: true })).toBe(true);
    expect(runnable({ lang: null, degraded: true, stepMs: null, rate: true })).toBe(false);
  });
});

describe('explore through store (#304 Part B §2)', () => {
  it('explore through store: a one-window pan issues no request', async () => {
    const B = 3_840_000;
    const H = 3_600_000;
    const T0 = 460_000 * B;
    const stub = new StubApi();
    const api = scriptedRange();
    api.auto = () => ({ series: [fn({ a: '1' }, () => 1)], scope: { epoch: 'stub', seq: 1 } });
    vi.spyOn(stub, 'queryRange').mockImplementation((t, r, s) => api.queryRange(t, r, s));
    const clock = { t: T0 + 30 * 86_400_000 };
    const store = createRangeStore({
      api: stub,
      scheduler: createScheduler(),
      now: () => clock.t,
      lengths: ONE_BUCKET,
    });
    store.observeScope('demo', { epoch: 'stub', seq: 1 }, clock.t);
    let pan: (w: { fromMs: number; toMs: number }) => void = () => undefined;
    let shown: unknown = null;
    function Run() {
      const [w, setW] = useState({ fromMs: T0, toMs: T0 + H });
      pan = setW;
      const run = useExploreRun({
        tenant: 'demo',
        q: 'up',
        inputs: { lang: null, degraded: true, stepMs: 15_000, rate: true },
        widthPx: 1200,
        window: w,
        anchorMs: clock.t,
        epoch: 0,
      });
      shown = run.shown;
      return null;
    }
    render(
      <Providers
        deps={{
          api: stub,
          queryClient: new QueryClient(),
          clock: createClock(() => clock.t),
          timeZone: 'UTC',
        }}
        rangeStore={store}
      >
        <Run />
      </Providers>,
    );
    await waitFor(() => {
      expect(api.calls.filter((c) => c.req.stepMs === 15_000)).toHaveLength(3);
    });
    const before = api.calls.length;
    act(() => {
      pan({ fromMs: T0 + H, toMs: T0 + 2 * H });
    });
    await waitFor(() => {
      expect(shown).not.toBeNull();
    });
    for (const c of api.calls.slice(before)) {
      expect(c.req.fromMs > T0 + 2 * H || c.req.toMs < T0 + H).toBe(true);
    }
  });
});

describe('explore: one level (#811)', () => {
  it('a 24 h chart keeps one level through an auto-refresh', async () => {
    const DAY = 86_400_000;
    const stub = new StubApi();
    const api = scriptedRange();
    api.auto = leveled(DEFAULT_ROLLUPS);
    vi.spyOn(stub, 'queryRange').mockImplementation((t, r, s) => api.queryRange(t, r, s));
    // The middle of a bucket at the 60 s step.
    const clock = { t: 115_000 * 15_360_000 + 7_680_000 };
    const store = createRangeStore({ api: stub, scheduler: createScheduler(), now: () => clock.t });
    store.observeScope('demo', { epoch: 'stub', seq: 1 }, clock.t);
    let setAnchor: (ms: number) => void = () => undefined;
    let run: ReturnType<typeof useExploreRun> | null = null;
    function Run() {
      const [anchorMs, set] = useState(clock.t);
      setAnchor = set;
      run = useExploreRun({
        tenant: 'demo',
        q: 'up',
        inputs: { lang: null, degraded: true, stepMs: 60_000, rate: true },
        widthPx: 632,
        window: { fromMs: anchorMs - DAY, toMs: anchorMs },
        anchorMs,
        epoch: 0,
      });
      return null;
    }
    render(
      <Providers
        deps={{
          api: stub,
          queryClient: new QueryClient(),
          clock: createClock(() => clock.t),
          timeZone: 'UTC',
        }}
        rangeStore={store}
      >
        <Run />
      </Providers>,
    );
    const levels = () => {
      const r = run?.shown?.result;
      return r?.kind === 'series' ? [...new Set(r.series[0]?.values)] : [];
    };
    await waitFor(() => {
      expect(run?.current).toBe(true);
    });
    await drain();
    expect(levels()).toHaveLength(1);
    const n = api.calls.length;
    clock.t += 30_000;
    act(() => {
      setAnchor(clock.t);
    });
    await waitFor(() => {
      expect(api.calls.length).toBeGreaterThan(n);
    });
    await drain(8);
    expect(levels()).toHaveLength(1);
  });
});

describe('explore rapid Refresh now (#561)', () => {
  it('each Refresh now sends one visible-run request, superseding the one in flight; none after the last', async () => {
    const B = 3_840_000;
    const H = 3_600_000;
    const T0 = 460_000 * B;
    const stub = new StubApi();
    const api = scriptedRange();
    const ans = () => ({ series: [fn({ a: '1' }, () => 1)], scope: { epoch: 'stub', seq: 1 } });
    api.auto = ans;
    vi.spyOn(stub, 'queryRange').mockImplementation((t, r, s) => api.queryRange(t, r, s));
    const clock = { t: T0 + 30 * 86_400_000 };
    const store = createRangeStore({
      api: stub,
      scheduler: createScheduler(),
      now: () => clock.t,
      lengths: ONE_BUCKET,
    });
    store.observeScope('demo', { epoch: 'stub', seq: 1 }, clock.t);
    const queryClient = new QueryClient();
    let setEpoch: (f: (n: number) => number) => void = () => undefined;
    function Run() {
      const [epoch, set] = useState(0);
      setEpoch = set;
      useExploreRun({
        tenant: 'demo',
        q: 'up',
        inputs: { lang: null, degraded: true, stepMs: 15_000, rate: true },
        widthPx: 1200,
        window: { fromMs: T0, toMs: T0 + H },
        anchorMs: clock.t,
        epoch,
      });
      return null;
    }
    render(
      <Providers
        deps={{
          api: stub,
          queryClient,
          clock: createClock(() => clock.t),
          timeZone: 'UTC',
        }}
        rangeStore={store}
      >
        <Run />
      </Providers>,
    );
    await waitFor(() => {
      expect(api.calls.filter((c) => c.req.stepMs === 15_000)).toHaveLength(3);
    });
    await drain(8);
    api.auto = null;
    const visibleRuns = () =>
      api.calls.filter(
        (c) => c.req.stepMs === 15_000 && c.req.fromMs <= T0 && c.req.toMs >= T0 + H,
      );
    const cold = visibleRuns().length;
    const N = 4;
    for (let k = 1; k <= N; k++) {
      // The shell's Refresh now under an absolute window: the epoch moves, and the data queries are
      // cancelled and refetched in the click, before the render.
      act(() => {
        setEpoch((n) => n + 1);
        void queryClient.cancelQueries({ queryKey: ['data'] });
        void queryClient.invalidateQueries({ queryKey: ['data'] });
      });
      await drain();
      expect(visibleRuns().length - cold).toBe(k);
    }
    const runs = visibleRuns().slice(cold);
    expect(runs.map((c) => c.signal?.aborted === true)).toEqual([
      ...Array.from({ length: N - 1 }, () => true),
      false,
    ]);
    runs.at(-1)?.respond(ans());
    api.auto = ans;
    await drain(8);
    expect(visibleRuns().slice(cold)).toHaveLength(N);
  });
});

describe('explore Refresh now during the cold load (#561)', () => {
  it('ends answered for the newest epoch, nothing left pending', async () => {
    const B = 3_840_000;
    const H = 3_600_000;
    const T0 = 460_000 * B;
    const stub = new StubApi();
    const api = scriptedRange();
    const ans = () => ({ series: [fn({ a: '1' }, () => 1)], scope: { epoch: 'stub', seq: 1 } });
    vi.spyOn(stub, 'queryRange').mockImplementation((t, r, s) => api.queryRange(t, r, s));
    const clock = { t: T0 + 30 * 86_400_000 };
    const store = createRangeStore({
      api: stub,
      scheduler: createScheduler(),
      now: () => clock.t,
      lengths: ONE_BUCKET,
    });
    store.observeScope('demo', { epoch: 'stub', seq: 1 }, clock.t);
    const queryClient = new QueryClient();
    let setEpoch: (f: (n: number) => number) => void = () => undefined;
    let shown: unknown = null;
    function Run() {
      const [epoch, set] = useState(0);
      setEpoch = set;
      const run = useExploreRun({
        tenant: 'demo',
        q: 'up',
        inputs: { lang: null, degraded: true, stepMs: 15_000, rate: true },
        widthPx: 600,
        window: { fromMs: T0, toMs: T0 + H },
        anchorMs: clock.t,
        epoch,
      });
      shown = run.shown;
      return null;
    }
    render(
      <Providers
        deps={{
          api: stub,
          queryClient,
          clock: createClock(() => clock.t),
          timeZone: 'UTC',
        }}
        rangeStore={store}
      >
        <Run />
      </Providers>,
    );
    const visibleRuns = () =>
      api.calls.filter(
        (c) => c.req.stepMs === 15_000 && c.req.fromMs <= T0 && c.req.toMs >= T0 + H,
      );
    await drain();
    expect(visibleRuns()).toHaveLength(1);
    for (let k = 1; k <= 2; k++) {
      // The shell's Refresh now: the epoch moves; the data queries are cancelled and refetched in
      // the click, before the render.
      act(() => {
        setEpoch((n) => n + 1);
        void queryClient.cancelQueries({ queryKey: ['data'] });
        void queryClient.invalidateQueries({ queryKey: ['data'] });
      });
      await drain();
      expect(visibleRuns()).toHaveLength(k + 1);
    }
    expect(visibleRuns().map((c) => c.signal?.aborted === true)).toEqual([true, true, false]);
    api.auto = ans;
    await waitFor(() => {
      expect(shown).not.toBeNull();
    });
    await drain(8);
    expect(visibleRuns()).toHaveLength(3);
    expect(api.open()).toEqual([]);
  });
});

// useExploreRun vis switch (#543, SRF-079): a top-k on a ranked vis sends rank mean (Auto too, a
// range Auto is never a stat); a stat sends none, under another run key.
describe('useExploreRun vis switch', () => {
  it('line ranks, stat does not, auto does', async () => {
    const stub = new StubApi();
    const api = scriptedRange();
    api.auto = () => ({ series: [fn({ a: '1' }, () => 1)], scope: { epoch: 'stub', seq: 1 } });
    const sent: RangeRequest[] = [];
    vi.spyOn(stub, 'queryRange').mockImplementation((t, r, s) => {
      sent.push(r);
      return api.queryRange(t, r, s);
    });
    let setVis: (v: VisParam) => void = () => undefined;
    function Run() {
      const [vis, set] = useState<VisParam>('line');
      setVis = set;
      useExploreRun({
        tenant: 'demo',
        q: 'topk(10,x)',
        inputs: { lang: null, degraded: true, stepMs: 15_000, rate: true },
        vis,
        widthPx: 1200,
        window: W,
      });
      return null;
    }
    render(
      <Providers
        deps={{ api: stub, queryClient: new QueryClient(), clock: createClock(), timeZone: 'UTC' }}
        rangeStore={createRangeStore({ api: stub, enabled: false })}
      >
        <Run />
      </Providers>,
    );
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(sent[0]?.rank).toBe('mean');
    act(() => {
      setVis('stat');
    });
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(sent[1]?.rank).toBeUndefined();
    act(() => {
      setVis('auto');
    });
    await waitFor(() => {
      expect(sent).toHaveLength(3);
    });
    expect(sent[2]?.rank).toBe('mean');
  });

  it('the run key holds the rank after the step', () => {
    const ranked = exploreRunKey('demo', 'topk(10,x)', 'range', true, W, 5000, 'mean');
    const raw = exploreRunKey('demo', 'topk(10,x)', 'range', true, W, 5000, null);
    expect(ranked[9]).toBe('mean');
    expect(ranked).not.toEqual(raw);
  });
});

describe('ExploreRun.current (#647 r2)', () => {
  it('false in the first render after a same-key epoch change, before the refetch starts', async () => {
    const B = 3_840_000;
    const H = 3_600_000;
    const T0 = 460_000 * B;
    const stub = new StubApi();
    const api = scriptedRange();
    api.auto = () => ({ series: [fn({ a: '1' }, () => 1)], scope: { epoch: 'stub', seq: 1 } });
    vi.spyOn(stub, 'queryRange').mockImplementation((t, r, s) => api.queryRange(t, r, s));
    const clock = { t: T0 + 30 * 86_400_000 };
    const store = createRangeStore({
      api: stub,
      scheduler: createScheduler(),
      now: () => clock.t,
      lengths: ONE_BUCKET,
    });
    store.observeScope('demo', { epoch: 'stub', seq: 1 }, clock.t);
    let setEpoch: (f: (n: number) => number) => void = () => undefined;
    // Every render's epoch, `current` and `fetching`, in order.
    const renders: { epoch: number; current: boolean; fetching: boolean }[] = [];
    function Run() {
      const [epoch, set] = useState(0);
      setEpoch = set;
      const run = useExploreRun({
        tenant: 'demo',
        q: 'up',
        inputs: { lang: null, degraded: true, stepMs: 15_000, rate: true },
        widthPx: 1200,
        window: { fromMs: T0, toMs: T0 + H },
        anchorMs: clock.t,
        epoch,
      });
      renders.push({ epoch, current: run.current, fetching: run.fetching });
      return null;
    }
    render(
      <Providers
        deps={{
          api: stub,
          queryClient: new QueryClient(),
          clock: createClock(() => clock.t),
          timeZone: 'UTC',
        }}
        rangeStore={store}
      >
        <Run />
      </Providers>,
    );
    await waitFor(() => {
      expect(renders.at(-1)?.current).toBe(true);
    });
    await drain(8);
    // A fixed-window refresh (or a same-key rerun): the epoch moves, the run key does not.
    act(() => {
      setEpoch((n) => n + 1);
    });
    const first = renders.find((r) => r.epoch === 1);
    expect(first).toBeDefined();
    // The store's view is behind: the old answer is not this run's, whether or not a fetch began.
    expect(first?.fetching).toBe(false);
    expect(first?.current).toBe(false);
    expect(renders.filter((r) => r.epoch === 1 && r.current && r.fetching)).toEqual([]);
    await waitFor(() => {
      expect(renders.at(-1)?.current).toBe(true);
    });
  });
});

describe('explore: a refused request is asked for again (#813)', () => {
  it.each([
    ['an instant query', 'scalar(vector(1))', 'auto', 'queryInstant'],
    ['a ranked query', 'topk(3, up)', 'line', 'queryRange'],
  ] as const)('%s', async (_name, q, vis, method) => {
    const stub = new StubApi();
    const sent = refuseFirst(stub, method, 1);
    let run: ReturnType<typeof useExploreRun> | null = null;
    function Run() {
      run = useExploreRun({
        tenant: 'demo',
        q,
        inputs: { lang: promql, degraded: false, stepMs: 15_000, rate: true },
        widthPx: 600,
        window: W,
        vis,
      });
      return null;
    }
    render(
      <Providers
        deps={{
          api: stub,
          queryClient: new QueryClient(),
          clock: createClock(() => W.toMs),
          timeZone: 'UTC',
        }}
      >
        <Run />
      </Providers>,
    );
    await waitFor(() => {
      expect(sent).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(run).toMatchObject({ error: null, fetching: true });
    await waitFor(
      () => {
        expect(run?.shown).not.toBeNull();
      },
      { timeout: 3_000 },
    );
    expect(sent).toHaveBeenCalledTimes(2);
  });
});

// #857: a window up to now, however long after its end the run is sent (another step, another kind).
it.each([
  ['a window up to now, asked 20 min later', true],
  ['a fixed window that ended just now', false],
])('%s: the answer knows when its last point was read', async (_n, toNow) => {
  const end = Date.UTC(2026, 0, 5, 12, 0, 7);
  let asOfMs: number | undefined;
  let done = false;
  function Run() {
    const r = useExploreRun({
      tenant: 'demo',
      q: 'up',
      inputs: { lang: null, degraded: true, stepMs: 15_000, rate: true },
      widthPx: 600,
      window: { fromMs: end - 3_600_000, toMs: end },
      toNow,
    }).shown?.result;
    if (r?.kind === 'series') {
      done = true;
      asOfMs = r.asOfMs;
    }
    return null;
  }
  const late = toNow ? 20 * 60_000 : 1_000;
  render(
    <Providers
      deps={{
        api: new StubApi(),
        queryClient: new QueryClient(),
        clock: createClock(() => end + late),
        timeZone: 'UTC',
      }}
    >
      <Run />
    </Providers>,
  );
  await waitFor(() => {
    expect(done).toBe(true);
  });
  expect(asOfMs).toBe(toNow ? end : undefined);
});
