/**
 * The level of the backtest's data (#814): PulsusDB picks the rollup level by a request's length, so
 * every request of a simulation has one length, short enough for blocks of 60 s by its documented
 * defaults; the points a request's end cuts off are dropped; at most three reads at a time; and the
 * backtest says when its data is averaged. The stand-in answers from the level PulsusDB would pick.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { offsetGrid, stubBacktestChunk } from '../api/stub/backtest';
import { ApiError, type BacktestChunk, type BacktestChunkRequest } from '../api/types';
import { ApiContext } from '../app/providers';
import { coreRule } from '../test/backtestSynth';
import { DEFAULT_ROLLUPS } from '../test/rangeApi';
import {
  chunksOf,
  fetchBacktest,
  useBacktest,
  withPast,
  type BacktestQuery,
  type BacktestWindow,
} from './backtest';
import { prepare, simulate } from './core/simulate';
import { emptyDraft, type RuleDraft } from './draft';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 0, 1);

afterEach(() => {
  vi.restoreAllMocks();
});

const stepOf = (req: BacktestChunkRequest): number =>
  ({ '30s': 30_000, '1m': MIN, '5m': 5 * MIN, '4h': 4 * HOUR })[req.draft.interval] ?? NaN;

/** A read's upstream length in ms: its first to its last tick. */
function lengthOf(req: BacktestChunkRequest, offsetMs = 0): number {
  const g = offsetGrid(req.from, req.to, stepOf(req), offsetMs);
  return g === null ? NaN : g.endMs - g.startMs;
}

/** The level in ms a request that long is answered from by the documented defaults; 0: raw. */
function levelOf(lengthMs: number): number {
  let level = 0;
  for (const [from, l] of DEFAULT_ROLLUPS) if (from <= lengthMs / 1000) level = l * 1000;
  return level;
}

/** Raw samples: 10 in the first two minutes of every hour, else 1. */
const spike = (t: number): number => (t % HOUR < 2 * MIN ? 10 : 1);

/** The stand-in: means over the level's blocks; a block the request's end cuts off reads −1. */
function averaged(req: BacktestChunkRequest): BacktestChunk {
  const level = levelOf(lengthOf(req));
  const end = req.to - (req.pastMs ?? 0);
  return stubBacktestChunk(req, 0, [{ job: 'x' }], (_s, t) => {
    if (level === 0) return spike(t);
    const from = Math.floor(t / level) * level;
    if (from + level - MIN > end) return -1;
    let sum = 0;
    for (let m = from; m < from + level; m += MIN) sum += spike(m);
    return sum / (level / MIN);
  });
}

/** The stand-in whose every value is its level in seconds. */
const leveled = (req: BacktestChunkRequest): BacktestChunk =>
  stubBacktestChunk(req, 0, [{ job: 'x' }], () => levelOf(lengthOf(req)) / 1000);

function apiOf(
  answer: (req: BacktestChunkRequest, signal?: AbortSignal) => Promise<BacktestChunk>,
): { api: StubApi; calls: BacktestChunkRequest[] } {
  const api = new StubApi();
  const calls: BacktestChunkRequest[] = [];
  vi.spyOn(api, 'backtestChunk').mockImplementation((req, signal) => {
    calls.push(req);
    return answer(req, signal);
  });
  return { api, calls };
}

const query = (window: BacktestWindow, interval: string, more = {}): BacktestQuery => {
  const draft = {
    kind: 'threshold',
    queries: [{ ref: 'A', lang: 'promql', text: 'x' }],
    condition: { ref: 'A' },
    interval,
  } as const;
  const intervalMs = stepOf({ draft } as unknown as BacktestChunkRequest);
  return { draft, ownerTeam: 'p', ruleUid: null, window, intervalMs, ...more };
};
const spanOf = (days: number, toMs = T0 + 60 * DAY): BacktestWindow => ({
  fromMs: toMs - days * DAY,
  toMs,
});

describe('one level per simulation (#814)', () => {
  it('requests of one length', () => {
    const cases: [number, string, number][] = [
      [1, '1m', 5],
      [7, '1m', 29],
      [30, '1m', 32],
      [7, '30s', 29],
      [30, '5m', 32],
      [7, '4h', 43], // a tick a request: raw, as the evaluator's
    ];
    for (const [days, interval, n] of cases) {
      const w = spanOf(days);
      const { intervalMs } = query(w, interval);
      const cs = chunksOf(w, intervalMs);
      expect(cs, `${String(days)} d at ${interval}`).toHaveLength(n);
      for (const offset of [0, 17_000]) {
        const ls = cs.map((c) =>
          lengthOf(
            { draft: { interval }, from: c.askFromMs, to: c.askToMs } as BacktestChunkRequest,
            offset,
          ),
        );
        expect(new Set(ls).size).toBe(1);
        expect(ls[0]).toBeLessThan(DAY);
        if (interval !== '4h') {
          // The dropped points cover one block of the next level.
          for (const c of cs) expect(c.askToMs - c.toMs).toBeGreaterThanOrEqual(12 * MIN);
        } else expect(ls[0]).toBe(0);
      }
      // Nothing before the window is asked for: its series would take places of the 500.
      expect(cs.map((c) => c.askFromMs)).toEqual(cs.map((c) => c.fromMs));
      // The kept parts are the window, each tick once.
      expect(cs[0]?.fromMs).toBe(w.fromMs);
      expect(cs.at(-1)?.toMs).toBe(w.toMs);
      cs.forEach((c, k) => {
        const next = cs[k + 1];
        if (next !== undefined) expect(next.fromMs).toBe(c.toMs + 1);
      });
    }
  });

  it('an hour gives the same firings in the newest request and in an older one', async () => {
    for (const interval of ['30s', '1m']) {
      const { api } = apiOf((r) => Promise.resolve(averaged(r)));
      // The spike starts 30 min before the first window's end, 30 h and more before the second's.
      const hour = T0 + 40 * DAY;
      const seen: number[][] = [];
      const values: number[][] = [];
      for (const end of [hour + 30 * MIN, hour + 30 * MIN + 30 * HOUR]) {
        const d = await fetchBacktest(api, query(spanOf(7, end), interval));
        if (d === 'noData') throw new Error('noData');
        const v = d.series[0]?.values ?? new Float64Array();
        expect(Math.min(...v)).toBe(1); // no point of a block that was cut off
        const at = (t: number): number => Math.round((t - d.startMs) / d.stepMs);
        values.push([...v.subarray(at(hour - 30 * MIN), at(hour + 25 * MIN))]);
        const r = coreRule({ intervalMs: d.stepMs });
        const sim = simulate(prepare(d), r);
        seen.push(
          sim.runs[0]?.records
            .filter((x) => x.to === 'firing' && x.t > hour - 30 * MIN && x.t < hour + 25 * MIN)
            .map((x) => x.t) ?? [],
        );
      }
      expect(values[0], interval).toEqual(values[1]);
      expect(seen[0], interval).toEqual(seen[1]);
      expect(seen[0]).toEqual([hour]);
    }
  });

  it('the past is joined tick for tick, without its cut-off points', async () => {
    const { api } = apiOf((r) => Promise.resolve(averaged(r)));
    const w = spanOf(7);
    const over = 90 * MIN;
    const past = await fetchBacktest(api, query(w, '1m', { pastMs: over }));
    if (past === 'noData') throw new Error('noData');
    expect([past.startMs, past.n]).toEqual([w.fromMs - over, 7 * 1_440 + 1]);
    const v = past.series[0]?.values ?? new Float64Array();
    expect(v.findIndex((x, i) => x !== spike(past.startMs + i * MIN))).toBe(-1);
  });

  it('series from outside the window take no place among the 500', async () => {
    const w = spanOf(7);
    const pods = Array.from({ length: 700 }, (_, i) => ({ pod: String(i) }));
    // 300 ended an hour before the window, 300 are in it, 100 start in the dropped points after it.
    const alive = (i: number, t: number): boolean =>
      i < 300 ? t < w.fromMs - HOUR : i < 600 ? t >= w.fromMs && t <= w.toMs : t > w.toMs + MIN;
    const { api } = apiOf((r) => {
      const a = stubBacktestChunk(r, 0, pods, () => 1);
      if ('ticks' in a) return Promise.resolve(a);
      // As the server: only series with a point in the read, at most 500.
      const held = a.series
        .map((s, i) => {
          const k = [...s.timestamps.keys()].filter((j) => alive(i, s.timestamps[j] ?? 0));
          return {
            ...s,
            timestamps: Float64Array.from(k, (j) => s.timestamps[j] ?? NaN),
            values: Float64Array.from(k, () => 1),
          };
        })
        .filter((s) => s.values.length > 0);
      const cut = held.length > 500;
      return Promise.resolve({
        ...a,
        series: held.slice(0, 500),
        completeness: { ...a.completeness, truncated: cut },
      });
    });
    const d = await fetchBacktest(api, query(w, '1m'));
    if (d === 'noData') throw new Error('noData');
    expect(d.series.map((s) => Number(s.labels['pod']))).toEqual(
      Array.from({ length: 300 }, (_, i) => 300 + i),
    );
    expect(d.truncated).toBe(false);
  });

  it('a cut past is said, as a cut window is', async () => {
    const { api } = apiOf((r) => {
      const a = averaged(r);
      if ('ticks' in a) return Promise.resolve(a);
      const truncated = r.pastMs !== undefined;
      return Promise.resolve({ ...a, completeness: { ...a.completeness, truncated } });
    });
    const over = 90 * MIN;
    const d = await fetchBacktest(api, query(spanOf(7), '1m'));
    const past = await fetchBacktest(api, query(spanOf(7), '1m', { pastMs: over }));
    if (d === 'noData') throw new Error('noData');
    expect(d.truncated).toBe(false);
    expect(withPast(d, past, over).truncated).toBe(true);
    expect(withPast(d, 'noData', over).truncated).toBe(false);
  });

  it('30 days, past and lead: one level each window', async () => {
    const { api, calls } = apiOf((r) => Promise.resolve(leveled(r)));
    const w = spanOf(30);
    await fetchBacktest(api, query(w, '1m'));
    await fetchBacktest(api, query(w, '1m', { pastMs: 90_000 }));
    // A lead of 6 h before a window of 30 d is read as the window is, not by its own length.
    await fetchBacktest(
      api,
      query({ fromMs: w.fromMs - 6 * HOUR, toMs: w.fromMs - 1 }, '1m', { levelOf: w }),
    );
    expect(new Set(calls.map((c) => lengthOf(c))).size).toBe(1);
    expect(levelOf(lengthOf(calls[0] as BacktestChunkRequest))).toBe(MIN);
  });
});

function draftOf(text = 'up', more: Partial<RuleDraft['condition']> = {}): RuleDraft {
  const base = emptyDraft('demo', 'demo', 'payments');
  return {
    ...base,
    title: '',
    queries: [{ ref: 'A', kind: 'query', text }],
    condition: { ...base.condition, type: 'threshold', op: 'above', value: '5', ...more },
    for: '0',
  };
}

function hook(
  answer: (req: BacktestChunkRequest, signal?: AbortSignal) => Promise<BacktestChunk>,
  draft: RuleDraft,
  w: BacktestWindow,
) {
  const s = apiOf(answer);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(
      ApiContext.Provider,
      { value: s.api },
      createElement(QueryClientProvider, { client: qc }, children),
    );
  const h = renderHook((d: RuleDraft) => useBacktest(d, 'payments', null, w), {
    wrapper,
    initialProps: draft,
  });
  return { ...s, ...h };
}

/** Reads the test answers one by one. */
function held() {
  const open: { req: BacktestChunkRequest; done: () => void }[] = [];
  let aborted = 0;
  const answer = (req: BacktestChunkRequest, signal?: AbortSignal): Promise<BacktestChunk> =>
    new Promise((resolve, reject) => {
      const e = {
        req,
        done: () => {
          open.splice(open.indexOf(e), 1);
          resolve(averaged(req));
        },
      };
      open.push(e);
      signal?.addEventListener('abort', () => {
        aborted++;
        open.splice(open.indexOf(e), 1);
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  return { open, answer, aborted: () => aborted };
}
const tick = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));

describe('the reads of a simulation (#814)', () => {
  const CHANGE = {
    type: 'change',
    op: 'increase',
    by: '1',
    byMode: 'absolute',
    over: '5m',
  } as const;

  it('at most three at a time, the past and the comparison included; no count before the last', async () => {
    const h = held();
    const { result, calls } = hook(h.answer, draftOf('up', CHANGE), spanOf(7));
    await waitFor(() => {
      expect(h.open.length).toBeGreaterThan(0);
    });
    let most = 0;
    for (let k = 0; k < 200 && (h.open.length > 0 || k < 3); k++) {
      await tick();
      most = Math.max(most, h.open.length);
      if (calls.length < 58) {
        // Nothing partial: no data, no figures, and it says that it's loading.
        expect(result.current.data).toBeNull();
        expect(result.current.figures).toBeNull();
        expect(result.current.status).toBe('loading');
      }
      act(() => {
        h.open[0]?.done();
      });
    }
    expect(most).toBe(3);
    // 29 of the window, 29 of its past, 1 comparison.
    expect(calls).toHaveLength(59);
    await waitFor(() => {
      expect(result.current.figures).not.toBeNull();
    });
  });

  it('a changed query and a closed editor cancel what is left', async () => {
    const h = held();
    const { calls, rerender, unmount } = hook(h.answer, draftOf('up'), spanOf(7));
    await waitFor(() => {
      expect(h.open).toHaveLength(3);
    });
    rerender(draftOf('down'));
    await waitFor(() => {
      expect(h.open).toHaveLength(3);
      expect(h.aborted()).toBe(3);
    });
    const text = (r: BacktestChunkRequest) => r.draft.queries[0]?.text;
    expect(h.open.map((o) => text(o.req))).toEqual(['down', 'down', 'down']);
    expect(calls.filter((c) => text(c) === 'up')).toHaveLength(3);
    unmount();
    await tick();
    expect(h.aborted()).toBe(6);
    expect(calls).toHaveLength(6);
  });

  it('a refused request is sent again once', async () => {
    const busy = () => new ApiError('busy', 'busy', { detail: { hint: { retryAfter: 0 } } });
    const seen = new Map<number, number>();
    const once = apiOf((r) => {
      const n = (seen.get(r.from) ?? 0) + 1;
      seen.set(r.from, n);
      return n === 1 ? Promise.reject(busy()) : Promise.resolve(averaged(r));
    });
    expect(await fetchBacktest(once.api, query(spanOf(7), '1m'))).not.toBe('noData');
    expect(once.calls).toHaveLength(58);
    const never = apiOf(() => Promise.reject(busy()));
    await expect(fetchBacktest(never.api, query(spanOf(7), '1m'))).rejects.toThrow('busy');
    expect(never.calls.length).toBeLessThanOrEqual(6);
  });
});

describe('a lead before 30 days (#814)', () => {
  it("is read at its window's length", async () => {
    const base = draftOf('ratio');
    const draft: RuleDraft = {
      ...base,
      condition: {
        ...base.condition,
        type: 'sloBurn',
        objective: '99.9',
        windows: [{ long: '1h', short: '5m', factor: '14.4' }],
      },
    };
    const w = spanOf(30);
    const h = hook((r) => Promise.resolve(averaged(r)), draft, w);
    await waitFor(() => {
      expect(h.result.current.figures).not.toBeNull();
    });
    expect(h.calls.filter((c) => c.from < w.fromMs)).toHaveLength(1);
    expect(new Set(h.calls.map((c) => lengthOf(c)))).toEqual(new Set([23 * HOUR + 11 * MIN]));
    h.unmount();
  });
});

describe('the backtest says when its data is averaged (#814)', () => {
  const short = (c: BacktestChunkRequest): boolean => c.to - c.from < HOUR;

  it('1 d and 7 d: when one short read differs', async () => {
    for (const days of [1, 7]) {
      const off = hook((r) => Promise.resolve(leveled(r)), draftOf(), spanOf(days));
      await waitFor(() => {
        expect(off.result.current.averaged).toBe('differs');
      });
      expect(off.calls.filter(short)).toHaveLength(1);
      const probe = off.calls.find(short) as BacktestChunkRequest;
      expect(lengthOf(probe)).toBeLessThan(HOUR);
      // Before the newest blocks, which are not complete yet.
      expect(probe.to).toBe(spanOf(days).toMs - 20 * MIN);
      off.unmount();
      // 60 s blocks of 1 min samples are the samples.
      const same = hook((r) => Promise.resolve(averaged(r)), draftOf(), spanOf(days));
      await waitFor(() => {
        expect(same.calls.filter(short)).toHaveLength(1);
      });
      await tick();
      expect(same.result.current.averaged).toBeNull();
      same.unmount();
    }
  });

  it('a comparison that fails or is refused: nothing said, nothing lost, not sent again', async () => {
    for (const code of ['internal', 'busy'] as const) {
      const h = hook(
        (r) => (short(r) ? Promise.reject(new ApiError(code, code)) : Promise.resolve(leveled(r))),
        draftOf(),
        spanOf(7),
      );
      await waitFor(() => {
        expect(h.calls.filter(short)).toHaveLength(1);
      });
      await waitFor(() => {
        expect(h.result.current.figures).not.toBeNull();
      });
      await tick();
      expect(h.result.current.averaged).toBeNull();
      expect(h.result.current.status).toBe('ready');
      expect(h.result.current.error).toBeNull();
      expect(h.calls.filter(short)).toHaveLength(1);
      h.unmount();
    }
  });

  it('30 d: always, with no comparison', async () => {
    const h = hook((r) => Promise.resolve(averaged(r)), draftOf(), spanOf(30));
    await waitFor(() => {
      expect(h.result.current.figures).not.toBeNull();
    });
    await tick();
    expect(h.result.current.averaged).toBe('always');
    expect(h.calls.filter(short)).toHaveLength(0);
  });
});
