/**
 * The backtest's fetch, join and context (#578 §4.1, §4.2; T16 §4.5, ALR-011) and the
 * simulation's inputs over joined data.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Api } from '../api/Api';
import { StubApi } from '../api/StubApi';
import { offsetGrid, stubBacktestChunk, stubBacktestContext } from '../api/stub/backtest';
import {
  ApiError,
  type BacktestChunk,
  type BacktestChunkRequest,
  type BacktestContext,
  type BacktestContextRequest,
  type PreviewDraft,
} from '../api/types';
import { ApiContext } from '../app/providers';
import type { RangeResult } from '../data/decode';
import { C0 } from '../test/rangeFixtures';
import { liveData, liveFirings, liveFixture, liveSpec, LIVE_STEP, LIVE_T0 } from '../test/liveBurn';
import { coreRule, mulberry32, oneSeries, randomData, statesOf, T0 } from '../test/backtestSynth';
import {
  chunksOf,
  fetchBacktest,
  joinChunks,
  leadNeedMs,
  MAX_LEAD_TICKS,
  useBacktest,
  useBacktestContext,
  type ContextInputs,
} from './backtest';
import { prepare, simulate, simulateNaive, tickInputs, type BacktestData } from './core/simulate';
import { draftFromSpec, emptyDraft, type RuleDraft } from './draft';

const MIN = 60_000;
const DAY = 1_440 * MIN;
const DRAFT: PreviewDraft = {
  kind: 'threshold',
  queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
  condition: { ref: 'A' },
  interval: '1m',
};

/** A range answer from startMs at 1 m of the series key → values. */
function chunk(startMs: number, n: number, series: Record<string, readonly number[]>): RangeResult {
  return {
    planned: {
      query: 'up',
      expanded: 'up',
      bytes: 2,
      valueType: 'unknown',
      rateCandidate: false,
      rateApplied: false,
      histogram: false,
    },
    startMs,
    endMs: startMs + (n - 1) * MIN,
    stepMs: MIN,
    series: Object.entries(series).map(([key, vs]) => ({
      key,
      labels: { k: key },
      timestamps: Float64Array.from(vs, (_, i) => startMs + i * MIN),
      values: Float64Array.from(vs),
    })),
    completeness: C0,
  };
}

/** An Api whose backtestChunk is `f`; anything else is the stub's. */
function apiWith(
  f: (req: BacktestChunkRequest, signal?: AbortSignal) => Promise<BacktestChunk>,
): Api {
  const api = new StubApi();
  vi.spyOn(api, 'backtestChunk').mockImplementation(f);
  return api;
}

describe('backtest fetch (#578 §4.1)', () => {
  it('chunksOf', () => {
    const w = { fromMs: T0, toMs: T0 + 30 * DAY };
    const cs = chunksOf(w, MIN);
    expect(cs).toHaveLength(32);
    expect(cs[0]?.fromMs).toBe(w.fromMs);
    expect(cs.at(-1)?.toMs).toBe(w.toMs);
    cs.forEach((c, k) => {
      // One length, whatever the grid's offset (#814).
      expect(c.askToMs - c.askFromMs + 1).toBe((23 * 60 + 12) * MIN);
      const next = cs[k + 1];
      if (next !== undefined) expect(next.fromMs).toBe(c.toMs + 1);
    });
  });

  it('join', () => {
    const a = chunk(T0, 3, { a: [1, 2, 3], b: [4, 5, 6] });
    const b = chunk(T0 + 3 * MIN, 2, { b: [7, 8], c: [9, 9] });
    const d = joinChunks([a, b], MIN, 2);
    if (d === 'noData') throw new Error('noData');
    expect(d.series.map((s) => s.key)).toEqual(['a', 'b']);
    expect(d.truncated).toBe(true);
    expect([d.startMs, d.n, d.stepMs]).toEqual([T0, 5, MIN]);
    expect([...(d.series[0]?.values ?? [])]).toEqual([1, 2, 3, NaN, NaN]);
    expect([...(d.series[1]?.values ?? [])]).toEqual([4, 5, 6, 7, 8]);
    // A zero-tick chunk is a no-op in the join.
    expect(joinChunks([{ ticks: 0 }, a, { ticks: 0 }], MIN)).toEqual(joinChunks([a], MIN));
  });

  it('knows a count of log lines by its planned text, in LogQL only', async () => {
    const counts = async (lang: string, query: string): Promise<true | undefined> => {
      const a = chunk(T0, 3, { a: [1, 2, 3] });
      const api = apiWith(() => Promise.resolve({ ...a, planned: { ...a.planned, query } }));
      const draft = { ...DRAFT, queries: [{ ref: 'A', lang, text: 'x' }] } as PreviewDraft;
      const window = { fromMs: T0, toMs: T0 + 2 * MIN };
      const q = { draft, ownerTeam: 't', ruleUid: null, window, intervalMs: MIN };
      const d = await fetchBacktest(api, q);
      if (d === 'noData') throw new Error('noData');
      return d.counts;
    };
    expect(await counts('logql', 'sum(rate({a="b"}[5m]))')).toBe(true);
    expect(await counts('logql', 'topk(3, rate({a="b"}[5m]))')).toBeUndefined();
    expect(await counts('promql', 'sum(rate(errors_total[5m]))')).toBeUndefined();
  });

  it('shared join', () => {
    // #673 §4.1: a cross-origin-isolated page joins into SharedArrayBuffers the shard workers read
    // in place; any other page into ArrayBuffers, copied to each worker.
    const a = chunk(T0, 3, { a: [1, 2, 3], b: [4, 5, 6] });
    const contents = (d: ReturnType<typeof joinChunks>) =>
      d === 'noData' ? [] : d.series.map((s) => [...s.values]);
    vi.stubGlobal('crossOriginIsolated', true);
    try {
      const shared = joinChunks([a], MIN);
      if (shared === 'noData') throw new Error('noData');
      for (const s of shared.series) expect(s.values.buffer).toBeInstanceOf(SharedArrayBuffer);
      vi.stubGlobal('crossOriginIsolated', false);
      const plain = joinChunks([a], MIN);
      if (plain === 'noData') throw new Error('noData');
      for (const s of plain.series) expect(s.values.buffer).toBeInstanceOf(ArrayBuffer);
      expect(contents(shared)).toEqual(contents(plain));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('abort', async () => {
    let calls = 0;
    let aborts = 0;
    const api = apiWith(
      (_req, signal) =>
        new Promise<BacktestChunk>((_, reject) => {
          calls++;
          signal?.addEventListener('abort', () => {
            aborts++;
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    );
    const ac = new AbortController();
    const run = fetchBacktest(
      api,
      {
        draft: DRAFT,
        ownerTeam: 'payments',
        ruleUid: null,
        window: { fromMs: T0, toMs: T0 + 30 * DAY },
        intervalMs: MIN,
      },
      ac.signal,
    );
    await waitFor(() => {
      expect(calls).toBe(3);
    });
    ac.abort();
    await expect(run).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(aborts).toBe(3);
    expect(calls).toBe(3);
  });

  it('a window that starts off the grid', async () => {
    const one = (offsetMs: number): Api =>
      apiWith((req) =>
        Promise.resolve(
          stubBacktestChunk(req, req.ruleUid === undefined ? 0 : offsetMs, [{ job: 'x' }], () => 1),
        ),
      );
    for (const [ruleUid, offset] of [
      [null, 0],
      ['saved', 17_000],
    ] as const) {
      for (const [span, n] of [
        [40_000 * MIN, 40_000],
        [30 * DAY, 43_200],
      ] as const) {
        const fromMs = T0 + 1;
        const toMs = fromMs + span;
        const requests: BacktestChunkRequest[] = [];
        const api = one(offset);
        const spy = vi.spyOn(api, 'backtestChunk');
        const d = await fetchBacktest(api, {
          draft: DRAFT,
          ownerTeam: 'p',
          ruleUid,
          window: { fromMs, toMs },
          intervalMs: MIN,
        });
        requests.push(...spy.mock.calls.map((c) => c[0]));
        expect(new Set(requests.map((r) => r.to - r.from)).size).toBe(1);
        if (d === 'noData') throw new Error('noData');
        const g = offsetGrid(fromMs, toMs, MIN, offset);
        expect(d.n, `${String(ruleUid)} ${String(span)}`).toBe(n);
        expect(g === null ? 0 : (g.endMs - g.startMs) / MIN + 1).toBe(n);
        expect(d.startMs).toBe(g?.startMs);
      }
    }
    const empty = apiWith(() => Promise.resolve({ ticks: 0 }));
    expect(
      await fetchBacktest(empty, {
        draft: DRAFT,
        ownerTeam: 'p',
        ruleUid: null,
        window: { fromMs: T0, toMs: T0 + DAY },
        intervalMs: MIN,
      }),
    ).toBe('noData');
  });
});

describe('backtest context (#578 §4.1)', () => {
  it('context key', async () => {
    const api = new StubApi();
    const seen: BacktestContextRequest[] = [];
    vi.spyOn(api, 'backtestContext').mockImplementation((body: BacktestContextRequest) => {
      seen.push(body);
      return Promise.resolve(stubBacktestContext(body));
    });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        ApiContext.Provider,
        { value: api },
        createElement(QueryClientProvider, { client: qc }, children),
      );
    const base: ContextInputs = {
      binding: 'A',
      ownerTeam: 'payments',
      ruleUid: null,
      window: { fromMs: T0, toMs: T0 + DAY },
      title: 'Checkout',
      severity: 'SEV2',
      labels: { team: 'a' },
      series: [{ job: 'x' }, {}],
    };
    const { result, rerender } = renderHook((i: ContextInputs) => useBacktestContext(i), {
      wrapper,
      initialProps: base,
    });
    await waitFor(() => {
      expect(result.current.data).not.toBeNull();
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.series).toEqual([{ labels: { job: 'x' } }, { labels: {} }]);
    const steps: ContextInputs[] = [
      { ...base, window: { fromMs: T0, toMs: T0 + 2 * DAY } },
      { ...base, series: [{ job: 'y' }, {}] },
      { ...base, labels: { team: 'b' } },
      { ...base, binding: 'B' },
    ];
    for (const [k, p] of steps.entries()) {
      rerender(p);
      await waitFor(() => {
        expect(seen).toHaveLength(k + 2);
      });
    }
    // Back to A's inputs: A's entry, no call.
    rerender(base);
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toHaveLength(5);
  });
});

describe('backtest simulation over joined data (#578 §4.2)', () => {
  it('drag sequence', () => {
    const d = randomData(mulberry32(42));
    const p = prepare(d);
    for (let k = 0; k < 30; k++) {
      const r = coreRule({
        cond: {
          type: 'threshold',
          op: 'above',
          value: k / 3,
          low: 0,
          high: 0,
          by: 0,
          percent: false,
          overMs: 0,
        },
      });
      const naive = simulateNaive(d, r);
      expect(naive.runs.length).toBeGreaterThan(0);
      expect(simulate(p, r), `threshold ${String(k / 3)}`).toEqual(naive);
    }
  });

  it('tick inputs', () => {
    const A = [NaN, 1, 1, 1, 1, 1, 1, NaN, 1];
    const B = [NaN, 1, 1, NaN, NaN, NaN, 1, NaN, NaN];
    const d: BacktestData = {
      startMs: T0,
      stepMs: MIN,
      n: A.length,
      series: [
        { key: 'a', labels: {}, values: Float64Array.from(A), past: null },
        { key: 'b', labels: {}, values: Float64Array.from(B), past: null },
      ],
      truncated: false,
    };
    const ins = tickInputs(d);
    const of = (series: number, i: number) =>
      ins.filter((x) => x.series === series && x.t === T0 + i * MIN).map((x) => x.result);
    expect(of(-1, 0)).toEqual([{ kind: 'noSeries', value: 0 }]);
    expect(of(0, 0)).toEqual([]);
    for (let i = 1; i <= 6; i++)
      expect(of(-1, i), `placeholder ${String(i)}`).toEqual([{ kind: 'value', value: NaN }]);
    for (const i of [3, 4, 5])
      expect(of(1, i), `B ${String(i)}`).toEqual([{ kind: 'noSeries', value: 0 }]);
    expect(of(1, 6)).toEqual([{ kind: 'value', value: 1 }]);
    for (const s of [-1, 0, 1])
      expect(of(s, 7), `tick 7 ${String(s)}`).toEqual([{ kind: 'noSeries', value: 0 }]);
  });

  it('change 90 s lookback', () => {
    const start = T0 + 12 * 60 * MIN;
    const f = (t: number): number => (t >= start + 3 * MIN ? 10 : 0);
    const ticks = Array.from({ length: 7 }, (_, i) => start + i * MIN);
    const d: BacktestData = {
      ...oneSeries(
        ticks.map(f),
        ticks.map((t) => f(t - 90_000)),
      ),
      startMs: start,
    };
    const r = coreRule({
      cond: {
        type: 'change',
        op: 'increase',
        by: 5,
        percent: false,
        overMs: 90_000,
        value: 0,
        low: 0,
        high: 0,
      },
    });
    const sim = simulate(prepare(d), r);
    expect(sim).toEqual(simulateNaive(d, r));
    expect(statesOf(sim, 0, d)).toEqual([
      'normal',
      'normal',
      'normal',
      'firing',
      'firing',
      'resolved',
      'resolved',
    ]);
  });
});

describe('backtest hook context states (review r1 #1)', () => {
  const ONE_DAY = { fromMs: T0, toMs: T0 + 2 * 60 * MIN };
  function draftOf(title: string): RuleDraft {
    const base = emptyDraft('demo', 'demo', 'payments');
    return {
      ...base,
      title,
      queries: [{ ref: 'A', kind: 'query', text: 'up' }],
      condition: { ...base.condition, type: 'threshold', op: 'above', value: '0' },
      for: '0',
    };
  }
  function setup(context: (body: BacktestContextRequest) => Promise<BacktestContext>) {
    const api = new StubApi();
    const ctx = vi.spyOn(api, 'backtestContext').mockImplementation(context);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        ApiContext.Provider,
        { value: api },
        createElement(QueryClientProvider, { client: qc }, children),
      );
    return { wrapper, ctx, qc, api };
  }

  it('change condition: no data before the past, none after its failure (r1 #1)', async () => {
    const { wrapper, api } = setup((b) => Promise.resolve(stubBacktestContext(b)));
    const real = api.backtestChunk.bind(api);
    let failPast: (e: unknown) => void = () => undefined;
    let mainDone = false;
    vi.spyOn(api, 'backtestChunk').mockImplementation((req, signal) => {
      if (req.pastMs !== undefined) {
        return new Promise<BacktestChunk>((_, reject) => {
          failPast = reject;
        });
      }
      return real(req, signal).then((c) => {
        mainDone = true;
        return c;
      });
    });
    const base = draftOf('Checkout');
    const draft: RuleDraft = {
      ...base,
      condition: {
        ...base.condition,
        type: 'change',
        op: 'increase',
        by: '1',
        byMode: 'absolute',
        over: '5m',
      },
    };
    const { result } = renderHook(() => useBacktest(draft, 'payments', null, ONE_DAY), {
      wrapper,
    });
    await waitFor(() => {
      expect(mainDone).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 50));
    // The main series alone is incomplete for a change condition: nothing to simulate yet.
    expect(result.current.status).toBe('loading');
    expect(result.current.data).toBeNull();
    expect(result.current.figures).toBeNull();
    act(() => {
      failPast(new ApiError('internal', 'past read failed'));
    });
    await waitFor(() => {
      expect(result.current.status).toBe('error');
    });
    expect(result.current.data).toBeNull();
    expect(result.current.figures).toBeNull();
  });

  it('change condition: a failed past refetch drops the data and figures (r2 #1)', async () => {
    const { wrapper, api, qc } = setup((b) => Promise.resolve(stubBacktestContext(b)));
    const real = api.backtestChunk.bind(api);
    let failPast = false;
    vi.spyOn(api, 'backtestChunk').mockImplementation((req, signal) =>
      req.pastMs !== undefined && failPast
        ? Promise.reject(new ApiError('internal', 'past read failed'))
        : real(req, signal),
    );
    const base = draftOf('Checkout');
    const draft: RuleDraft = {
      ...base,
      condition: {
        ...base.condition,
        type: 'change',
        op: 'increase',
        by: '1',
        byMode: 'absolute',
        over: '5m',
      },
    };
    const { result } = renderHook(() => useBacktest(draft, 'payments', null, ONE_DAY), {
      wrapper,
    });
    await waitFor(() => {
      expect(result.current.figures).not.toBeNull();
    });
    expect(result.current.data).not.toBeNull();
    // A background refetch of the past fails; the query keeps the earlier answer as its data.
    failPast = true;
    await act(async () => {
      await qc.refetchQueries({ predicate: (q) => q.queryKey.includes('past') });
    });
    await waitFor(() => {
      expect(result.current.status).toBe('error');
    });
    expect(result.current.data).toBeNull();
    expect(result.current.figures).toBeNull();
  });

  it('context loading', async () => {
    const { wrapper, ctx } = setup(() => new Promise<BacktestContext>(() => undefined));
    const { result } = renderHook(
      () => useBacktest(draftOf('Checkout'), 'payments', null, ONE_DAY),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.figures).not.toBeNull();
    });
    expect(ctx).toHaveBeenCalled();
    expect(result.current.status).toBe('contextLoading');
    expect(result.current.figures?.fired).toBeGreaterThan(0);
    expect(result.current.figures?.pagesPerMonth).toBeNull();
    expect(result.current.figures?.matched).toBeNull();
    expect(result.current.figures?.medianLeadMs).toBeNull();
  });

  it('context failed', async () => {
    const boom = new ApiError('unavailable', 'policy store down');
    const { wrapper } = setup(() => Promise.reject(boom));
    const { result } = renderHook(
      () => useBacktest(draftOf('Checkout'), 'payments', null, ONE_DAY),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.status).toBe('contextError');
    });
    expect(result.current.error).toBe(boom);
    expect(result.current.figures?.fired).toBeGreaterThan(0);
    expect(result.current.figures?.pagesPerMonth).toBeNull();
  });

  it('context not asked without a title', async () => {
    const { wrapper, ctx } = setup((b) => Promise.resolve(stubBacktestContext(b)));
    const { result } = renderHook(() => useBacktest(draftOf(''), 'payments', null, ONE_DAY), {
      wrapper,
    });
    await waitFor(() => {
      expect(result.current.figures).not.toBeNull();
    });
    expect(ctx).not.toHaveBeenCalled();
    expect(result.current.figures?.pagesPerMonth).toBeNull();
  });

  it('context ready', async () => {
    const { wrapper } = setup((b) => Promise.resolve(stubBacktestContext(b)));
    const { result } = renderHook(
      () => useBacktest(draftOf('Checkout'), 'payments', null, ONE_DAY),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    expect(typeof result.current.figures?.pagesPerMonth).toBe('number');
  });

  it('context refetch failed (review r2)', async () => {
    const boom = new ApiError('unavailable', 'policy store down');
    let fail = false;
    const { wrapper, qc } = setup((b) =>
      fail ? Promise.reject(boom) : Promise.resolve(stubBacktestContext(b)),
    );
    const { result } = renderHook(
      () => useBacktest(draftOf('Checkout'), 'payments', null, ONE_DAY),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.status).toBe('ready');
    });
    expect(typeof result.current.figures?.pagesPerMonth).toBe('number');
    // A background refetch fails; the query keeps the earlier answer as its data.
    fail = true;
    await qc.refetchQueries({ queryKey: ['backtestContext'] });
    await waitFor(() => {
      expect(result.current.status).toBe('contextError');
    });
    expect(result.current.error).toBe(boom);
    expect(result.current.context).toBeNull();
    expect(result.current.figures?.fired).toBeGreaterThan(0);
    expect(result.current.figures?.pagesPerMonth).toBeNull();
    expect(result.current.figures?.matched).toBeNull();
    expect(result.current.figures?.medianLeadMs).toBeNull();
  });

  it('useBacktestContext: no data after a failed refetch (review r3)', async () => {
    const boom = new ApiError('unavailable', 'policy store down');
    let fail = false;
    const { wrapper, qc } = setup((b) =>
      fail ? Promise.reject(boom) : Promise.resolve(stubBacktestContext(b)),
    );
    const inputs: ContextInputs = {
      binding: 'A',
      ownerTeam: 'payments',
      ruleUid: null,
      window: ONE_DAY,
      title: 'Checkout',
      severity: 'SEV2',
      labels: {},
      series: [{}],
    };
    const { result } = renderHook(() => useBacktestContext(inputs), { wrapper });
    await waitFor(() => {
      expect(result.current.data).not.toBeNull();
    });
    fail = true;
    await qc.refetchQueries({ queryKey: ['backtestContext'] });
    await waitFor(() => {
      expect(result.current.error).toBe(boom);
    });
    expect(result.current.data).toBeNull();
  });
});

describe('SLO burn lead (#684 §4.4)', () => {
  const HOUR = 60 * MIN;
  /** A request's points after the part it is for (#814). */
  const PAD = 12 * MIN;
  const isLead = (c: BacktestChunkRequest, fromMs: number): boolean =>
    c.to === fromMs - 1 + PAD || c.to < fromMs;
  it('lead ladder cap', () => {
    // The smallest rung of 1 h, 6 h, 1 d, 3 d, 7 d at or above the longest window, within
    // 10 000 ticks; else the longest window exactly.
    const ticks = (longestMs: number, iv: number) => leadNeedMs(longestMs, iv) / iv;
    expect(MAX_LEAD_TICKS).toBe(10_000);
    expect(ticks(5 * MIN, MIN)).toBe(60);
    expect(ticks(HOUR, MIN)).toBe(60);
    expect(ticks(2 * HOUR, MIN)).toBe(360);
    expect(ticks(3 * DAY, MIN)).toBe(4_320);
    // The 7 d rung is 10 080 ticks at 1 m: over the cap, so 4 d exactly.
    expect(ticks(4 * DAY, MIN)).toBe(5_760);
    expect(ticks(6 * DAY + 22 * HOUR + 40 * MIN, MIN)).toBe(10_000);
    expect(ticks(3 * DAY, 30_000)).toBe(8_640);
  });

  function burnDraft(long: string): RuleDraft {
    const base = emptyDraft('demo', 'demo', 'payments');
    return {
      ...base,
      title: '',
      queries: [{ ref: 'A', kind: 'query', text: 'ratio' }],
      condition: {
        ...base.condition,
        type: 'sloBurn',
        ref: 'A',
        objective: '99.9',
        windows: [
          { long, short: '5m', factor: '14.4' },
          { long: '6h', short: '30m', factor: '6' },
        ],
      },
      interval: '1m',
      for: '0',
    };
  }

  function harness(answer: (req: BacktestChunkRequest) => BacktestChunk) {
    const api = new StubApi();
    const calls: BacktestChunkRequest[] = [];
    vi.spyOn(api, 'backtestChunk').mockImplementation((req) => {
      calls.push(req);
      return Promise.resolve(answer(req));
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        ApiContext.Provider,
        { value: api },
        createElement(QueryClientProvider, { client: qc }, children),
      );
    return { wrapper, calls };
  }

  it('lead fetch', async () => {
    const W = { fromMs: T0 + 7 * DAY, toMs: T0 + 14 * DAY - MIN };
    const { wrapper, calls } = harness((req) =>
      isLead(req, W.fromMs)
        ? stubBacktestChunk(req, 0, [{ k: 'a' }, { k: 'z' }], (s) => (s === 0 ? 0.002 : 0.5))
        : stubBacktestChunk(req, 0, [{ k: 'a' }, { k: 'b' }], () => 0.0005),
    );
    const leads = () => calls.filter((c) => isLead(c, W.fromMs));
    const mains = () => calls.filter((c) => !isLead(c, W.fromMs) && c.to - c.from >= HOUR);
    const { result, rerender } = renderHook(
      ({ long }: { long: string }) => useBacktest(burnDraft(long), 'payments', null, W),
      { wrapper, initialProps: { long: '1h' } },
    );
    await waitFor(() => {
      expect(result.current.figures).not.toBeNull();
    });
    // One lead read of the 6 h rung, outside the window's ticks but for its pad; the window's
    // chunks and the read it is compared with (#814).
    expect(leads().map((c) => [c.from, c.to])).toEqual([[W.fromMs - 6 * HOUR, W.fromMs - 1 + PAD]]);
    expect(mains()).toHaveLength(28);
    await waitFor(() => {
      expect(calls).toHaveLength(30);
    });
    const d = result.current.data;
    expect(d?.lead).toBe(360);
    expect(d?.n).toBe(360 + 10_080);
    expect(d?.startMs).toBe(W.fromMs - 6 * HOUR);
    // The lead-only series is dropped; a's lead is its lead read's.
    expect(d?.series.map((s) => s.labels)).toEqual([{ k: 'a' }, { k: 'b' }]);
    expect(d?.series[0]?.values[0]).toBe(0.002);
    expect(d?.series[0]?.values[360]).toBe(0.0005);
    expect(Number.isNaN(d?.series[1]?.values[0])).toBe(true);
    expect(result.current.problem).toBeNull();
    const engineData = d;

    // 1h → 2h: the longest is still 6 h: no read, the same data, the rule re-run.
    rerender({ long: '2h' });
    await waitFor(() => {
      expect(result.current.rule?.cond.windows?.[0]?.longTicks).toBe(120);
    });
    await new Promise((r) => setTimeout(r, 600));
    expect(calls).toHaveLength(30);
    expect(result.current.data).toBe(engineData);
    expect(result.current.figures).not.toBeNull();

    // A window being typed builds no rule: the held lead and the data stay.
    rerender({ long: '1' });
    await waitFor(() => {
      expect(result.current.problem).toBe('invalid');
    });
    expect(result.current.data).toBe(engineData);
    expect(calls).toHaveLength(30);

    // 2h → 1d: the lead is too short: no backtest until the 1 d rung is read, in four chunks.
    rerender({ long: '1d' });
    expect(result.current.problem).toBe('unsupported');
    expect(result.current.figures).toBeNull();
    await waitFor(() => {
      expect(result.current.data?.lead).toBe(1_440);
    });
    expect(leads().map((c) => c.from)).toEqual([6, 24, 18, 12, 6].map((h) => W.fromMs - h * HOUR));
    expect(mains()).toHaveLength(28);
    await waitFor(() => {
      expect(result.current.figures).not.toBeNull();
    });
    expect(result.current.problem).toBeNull();
    const longer = result.current.data;

    // 1d → 6h: the held lead covers it: no read.
    rerender({ long: '6h' });
    await new Promise((r) => setTimeout(r, 600));
    expect(calls).toHaveLength(34);
    expect(result.current.data).toBe(longer);
    expect(result.current.problem).toBeNull();
  });

  it('no backtest while the lead is missing', async () => {
    const W = { fromMs: T0 + DAY, toMs: T0 + 2 * DAY - MIN };
    const held: (() => void)[] = [];
    const api = new StubApi();
    vi.spyOn(api, 'backtestChunk').mockImplementation(
      (req) =>
        new Promise((resolve) => {
          const answer = stubBacktestChunk(req, 0, [{ k: 'a' }], () => 0.0005);
          if (isLead(req, W.fromMs)) {
            held.push(() => {
              resolve(answer);
            });
          } else resolve(answer);
        }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        ApiContext.Provider,
        { value: api },
        createElement(QueryClientProvider, { client: qc }, children),
      );
    const { result } = renderHook(() => useBacktest(burnDraft('1h'), 'payments', null, W), {
      wrapper,
    });
    await waitFor(() => {
      expect(held).toHaveLength(1);
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(result.current.problem).toBe('unsupported');
    expect(result.current.rule).toBeNull();
    expect(result.current.figures).toBeNull();
    act(() => {
      held[0]?.();
    });
    await waitFor(() => {
      expect(result.current.figures).not.toBeNull();
    });
    expect(result.current.problem).toBeNull();
  });

  it('live fixture through the lead (#684 §5, issue AC 1)', async () => {
    const fx = liveFixture();
    const W = {
      fromMs: LIVE_T0 + fx.lead * LIVE_STEP,
      toMs: LIVE_T0 + (fx.ticks - 1) * LIVE_STEP,
    };
    const values = liveData(fx).series.map((s) => s.values);
    const { wrapper, calls } = harness((req) =>
      stubBacktestChunk(
        req,
        0,
        fx.series.map((s) => s.labels),
        (s, t) => values[s]?.[(t - LIVE_T0) / LIVE_STEP] ?? NaN,
      ),
    );
    const draft = { ...draftFromSpec(liveSpec(fx)), title: '' };
    const { result } = renderHook(() => useBacktest(draft, 'payments', null, W), { wrapper });
    await waitFor(() => {
      expect(result.current.figures).not.toBeNull();
    });
    // The 6 h rung is the fixture's lead exactly.
    expect(calls.filter((c) => isLead(c, W.fromMs)).map((c) => c.from)).toEqual([LIVE_T0]);
    const markers = [...(result.current.figures?.markers ?? [])].sort(
      (a, b) => a.t - b.t || a.series - b.series,
    );
    expect(markers).toEqual(liveFirings(fx));
    expect(result.current.figures?.fired).toBe(liveFirings(fx).length);
  });
});
