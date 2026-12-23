/**
 * A backtest's request that hangs (#814): given up after 10 s, in the browser and at the server
 * (504), and sent again once; after the second time the backtest fails, Retry asks only for what is
 * missing, and the count of requests answered moves meanwhile.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { stubBacktestChunk } from '../api/stub/backtest';
import { ApiError, type BacktestChunk, type BacktestChunkRequest } from '../api/types';
import { ApiContext } from '../app/providers';
import { fetchBacktest, useBacktestData, type BacktestQuery } from './backtest';
import { emptyDraft, type RuleDraft } from './draft';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TO = Date.UTC(2026, 1, 1);
const WEEK = { fromMs: TO - 7 * DAY, toMs: TO };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const Q: BacktestQuery = {
  draft: {
    kind: 'threshold',
    queries: [{ ref: 'A', lang: 'promql', text: 'x' }],
    condition: { ref: 'A' },
    interval: '1m',
  },
  ownerTeam: 'p',
  ruleUid: null,
  window: WEEK,
  intervalMs: MIN,
};
const ok = (r: BacktestChunkRequest): BacktestChunk =>
  stubBacktestChunk(r, 0, [{ job: 'x' }], () => 1);
const hang = (signal?: AbortSignal): Promise<BacktestChunk> =>
  new Promise((_, reject) => {
    signal?.addEventListener('abort', () => {
      reject(new DOMException('aborted', 'AbortError'));
    });
  });

/** An Api answering the nth sending (0 first) of each request. */
function apiOf(
  answer: (r: BacktestChunkRequest, n: number, s?: AbortSignal) => Promise<BacktestChunk>,
) {
  const api = new StubApi();
  const calls: { from: number; signal: AbortSignal | undefined }[] = [];
  vi.spyOn(api, 'backtestChunk').mockImplementation((r, signal) => {
    const n = calls.filter((c) => c.from === r.from).length;
    calls.push({ from: r.from, signal });
    return answer(r, n, signal);
  });
  return { api, calls };
}

/** The start of a request in the middle of the window. */
const STUCK = TO - 3 * DAY;

describe('a backtest request that hangs (#814)', () => {
  it('is cancelled after 10 s and sent again once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { api, calls } = apiOf((r, n, s) =>
      r.from === STUCK && n === 0 ? hang(s) : Promise.resolve(ok(r)),
    );
    const done = fetchBacktest(api, Q);
    await vi.advanceTimersByTimeAsync(9_900);
    const first = calls.filter((c) => c.from === STUCK);
    expect(first).toHaveLength(1);
    expect(first[0]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    // Cancelled, so the server ends it too; then sent again.
    expect(first[0]?.signal?.aborted).toBe(true);
    expect(calls.filter((c) => c.from === STUCK)).toHaveLength(2);
    expect(await done).not.toBe('noData');
    expect(calls).toHaveLength(30);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the server's 504 is sent again once, without a wait", async () => {
    const late = () => Promise.reject(new ApiError('timeout', 'the query timed out'));
    const once = apiOf((r, n) => (r.from === STUCK && n === 0 ? late() : Promise.resolve(ok(r))));
    expect(await fetchBacktest(once.api, Q)).not.toBe('noData');
    expect(once.calls).toHaveLength(30);
    const twice = apiOf((r) => (r.from === STUCK ? late() : Promise.resolve(ok(r))));
    await expect(fetchBacktest(twice.api, Q)).rejects.toMatchObject({ kind: 'timeout' });
    expect(twice.calls.filter((c) => c.from === STUCK)).toHaveLength(2);
  });

  it('hung twice: the backtest fails as timed out and cancels the others', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { api, calls } = apiOf((_r, _n, s) => hang(s));
    const done = expect(fetchBacktest(api, Q)).rejects.toMatchObject({ kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(20_100);
    await done;
    expect(calls).toHaveLength(6);
    expect(calls.every((c) => c.signal?.aborted)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  function hookOf(
    answer: (r: BacktestChunkRequest, n: number, s?: AbortSignal) => Promise<BacktestChunk>,
    windows = '',
  ) {
    const { api, calls } = apiOf(answer);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        ApiContext.Provider,
        { value: api },
        createElement(QueryClientProvider, { client: qc }, children),
      );
    const base = emptyDraft('demo', 'demo', 'payments');
    const draft = (text: string, long: string): RuleDraft => ({
      ...base,
      queries: [{ ref: 'A', kind: 'query', text }],
      condition:
        long === ''
          ? { ...base.condition, type: 'threshold', op: 'above', value: '5' }
          : {
              ...base.condition,
              type: 'sloBurn',
              objective: '99.9',
              windows: [{ long, short: '5m', factor: '6' }],
            },
    });
    const h = renderHook(
      (p: { text: string; long: string }) =>
        useBacktestData(draft(p.text, p.long), 'payments', null, WEEK),
      { wrapper, initialProps: { text: 'up', long: windows } },
    );
    return { ...h, calls, qc };
  }

  it("another query never gets the failed one's answers", async () => {
    let value = 1;
    const h = hookOf((r) =>
      r.from === STUCK && value === 1
        ? Promise.reject(new ApiError('timeout', 'late'))
        : Promise.resolve(stubBacktestChunk(r, 0, [{ job: 'x' }], () => value)),
    );
    await waitFor(() => {
      expect(h.result.current.status).toBe('error');
    });
    value = 2;
    h.rerender({ text: 'down', long: '' });
    await waitFor(() => {
      expect(h.result.current.data).not.toBeNull();
    });
    expect(new Set(h.result.current.data?.series[0]?.values)).toEqual(new Set([2]));
  });

  it('a Retry of a refetch that failed loads, and says so', async () => {
    let mode: 'ok' | 'late' | 'open' = 'ok';
    const free: (() => void)[] = [];
    const h = hookOf((r) => {
      if (mode === 'late') return Promise.reject(new ApiError('timeout', 'late'));
      if (mode === 'ok') return Promise.resolve(ok(r));
      return new Promise((resolve) => {
        free.push(() => {
          resolve(ok(r));
        });
      });
    });
    await waitFor(() => {
      expect(h.result.current.data).not.toBeNull();
    });
    mode = 'late';
    await act(() => h.qc.refetchQueries({ predicate: (q) => !q.queryKey.includes('probe') }));
    await waitFor(() => {
      expect(h.result.current.status).toBe('error');
    });
    mode = 'open';
    act(() => {
      h.result.current.retry();
    });
    await waitFor(() => {
      expect(h.result.current.status).toBe('loading');
    });
    expect(h.result.current.data).toBeNull();
    mode = 'ok';
    act(() => {
      for (const f of free.splice(0)) f();
    });
    await waitFor(() => {
      expect(h.result.current.data).not.toBeNull();
    });
  });

  it('a Retry after an earlier "no data" loads too', async () => {
    let mode: 'none' | 'late' | 'open' = 'none';
    const h = hookOf((_r, _n, s) =>
      mode === 'none'
        ? Promise.resolve({ ticks: 0 })
        : mode === 'late'
          ? Promise.reject(new ApiError('timeout', 'late'))
          : hang(s),
    );
    await waitFor(() => {
      expect(h.result.current.status).toBe('noData');
    });
    mode = 'late';
    await act(() => h.qc.refetchQueries());
    await waitFor(() => {
      expect(h.result.current.status).toBe('error');
    });
    mode = 'open';
    act(() => {
      h.result.current.retry();
    });
    await waitFor(() => {
      expect(h.result.current.status).toBe('loading');
    });
    h.unmount();
  });

  it('a longer burn window loads from the first moment', async () => {
    const h = hookOf((r) => Promise.resolve(ok(r)), '1h');
    await waitFor(() => {
      expect(h.result.current.status).toBe('ready');
    });
    h.rerender({ text: 'up', long: '1d' });
    // Before the 0.4 s after which its lead is read.
    expect(h.result.current.rule).toBeNull();
    expect(h.result.current.status).toBe('loading');
    await waitFor(() => {
      expect(h.result.current.rule).not.toBeNull();
    });
  });

  it('counts what is answered, and Retry asks only for what is missing', async () => {
    let broken = true;
    const { api, calls } = apiOf((r) =>
      r.from === STUCK && broken
        ? Promise.reject(new ApiError('timeout', 'late'))
        : Promise.resolve(ok(r)),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        ApiContext.Provider,
        { value: api },
        createElement(QueryClientProvider, { client: qc }, children),
      );
    const base = emptyDraft('demo', 'demo', 'payments');
    const draft: RuleDraft = {
      ...base,
      queries: [{ ref: 'A', kind: 'query', text: 'up' }],
      condition: { ...base.condition, type: 'threshold', op: 'above', value: '5' },
    };
    const { result } = renderHook(() => useBacktestData(draft, 'payments', null, WEEK), {
      wrapper,
    });
    const seen: (string | null)[] = [];
    result.current.progress.subscribe(() => {
      const c = result.current.progress.counts();
      seen.push(c === null ? null : `${String(c.done)}/${String(c.total)}`);
    });
    await waitFor(() => {
      expect(result.current.status).toBe('error');
    });
    const answered = new Set(calls.map((c) => c.from).filter((f) => f !== STUCK));
    expect(answered.size).toBeGreaterThan(5);
    expect(seen).toContain('5/29');
    broken = false;
    const before = calls.length;
    act(() => {
      result.current.retry();
    });
    await waitFor(() => {
      expect(result.current.data).not.toBeNull();
    });
    const again = calls.slice(before).filter((c) => c.from > WEEK.fromMs - DAY);
    const chunks = again.filter((c) => (c.from - WEEK.fromMs) % (6 * HOUR) === 0);
    expect(chunks.some((c) => c.from === STUCK)).toBe(true);
    // What was in flight when it failed may be asked again, nothing that was joined.
    expect(chunks.length).toBeLessThanOrEqual(29 - answered.size + 2);
    expect(seen.at(-1)).toBe('29/29');
  });
});
