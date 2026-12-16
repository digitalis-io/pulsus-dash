// unit:log-patterns-view (#377 §5.3, file L): `LoadedPatterns`' status calls (T26-044, T26-049,
// T26-052): the first 200 templates without a status in Care order, only after the scan settles,
// one call in flight per pager, send times ≥ 2 s apart, baselines kept apart, statuses and an
// empty baseline, failures and Retry, new pages, a freed template asked again, and dispose. Fake
// timers; `now` is the faked `Date.now`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type PatternStatus } from '../api/types';
import type { LogFrame } from '../data/logFrame';
import { patternsR } from '../test/patternsFixture';
import { at, linesFrame, WINDOW } from '../test/patternLines';
import { scriptedLogsApi, type ScriptedLogsApi } from '../test/scriptedLogsApi';
import { streamsResult } from '../test/logFrames';
import { allSeen, statusApi, statusesResult, type Answer } from '../test/statusApi';
import { LoadedPatterns } from './loadedPatterns';
import type { BufferCaps } from './logBuffer';
import { LogPager, type LogPagerInput } from './logPager';

const input: LogPagerInput = {
  tenant: 't1',
  query: '{app="checkout"} |= "payments"',
  fromMs: WINDOW.fromMs,
  toMs: WINDOW.toMs,
  widthPx: 800,
  direction: 'backward',
};

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const word = (i: number): string => `${LETTERS[Math.floor(i / 26)] ?? ''}${LETTERS[i % 26] ?? ''}`;
/** `n` templates `job <word> started`, template i on i + 1 lines. */
function manyFrame(n: number): LogFrame {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) lines.push(`job ${word(i)} started`);
  return linesFrame(lines, at(12, 10));
}
const tpl = (i: number): string => `job ${word(i)} started`;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(0);
});
afterEach(() => {
  vi.useRealTimers();
});

/** Settles a scripted log answer: its handler runs after a 0 ms timer. */
async function settled(p: Promise<void>): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await p;
}

async function pagerOf(frame: LogFrame, caps?: BufferCaps, cursor: string | null = 'c1') {
  const logs = scriptedLogsApi();
  const pager = new LogPager(logs, input, caps);
  void pager.start();
  await settled(logs.resolve(0, streamsResult(frame, cursor)));
  return { pager, logs };
}

async function loadTail(
  pager: LogPager,
  logs: ScriptedLogsApi,
  frame: LogFrame,
  cursor: string | null,
) {
  void pager.loadTail();
  await settled(logs.resolve(logs.calls.length - 1, streamsResult(frame, cursor)));
}

function loaded(pager: LogPager): LoadedPatterns {
  const lp = pager.patterns.loaded(() => new LoadedPatterns(pager, { now: () => Date.now() }));
  if (lp === null) throw new Error('pager disposed');
  return lp;
}

/** Steps the index to complete, then pumps (as the hook does). */
function scan(lp: LoadedPatterns, pager: LogPager): void {
  for (let i = 0; i < 1000 && !lp.index.step(pager.buffer, WINDOW, 4096); i++);
  lp.pump();
}

const advance = (ms: number): Promise<void> =>
  vi.advanceTimersByTimeAsync(ms).then(() => undefined);

describe('unit:log-patterns-view (LoadedPatterns)', () => {
  it('batch order: the 200 largest first, the rest 2 s after the first send', async () => {
    const { pager } = await pagerOf(manyFrame(250));
    const api = statusApi();
    const lp = loaded(pager);
    lp.show(api, '7d');
    scan(lp, pager);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.at).toBe(0);
    expect(api.calls[0]?.req.templates).toEqual(
      Array.from({ length: 200 }, (_, i) => tpl(249 - i)),
    );
    expect(api.calls[0]?.req).toMatchObject({ query: input.query, baseline: '7d' });
    await advance(1999);
    expect(api.calls).toHaveLength(1);
    await advance(1);
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]?.at).toBe(2000);
    expect(api.calls[1]?.req.templates).toEqual(Array.from({ length: 50 }, (_, i) => tpl(49 - i)));
  });

  it('settle first: no call until the scan is complete', async () => {
    const { pager } = await pagerOf(manyFrame(10));
    const api = statusApi();
    const lp = loaded(pager);
    lp.show(api, '7d');
    expect(lp.index.step(pager.buffer, WINDOW, 4)).toBe(false);
    lp.pump();
    await advance(3000);
    expect(api.calls).toHaveLength(0);
    scan(lp, pager);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.req.templates).toHaveLength(10);
  });

  it('one in flight: call 2 waits for call 1 to answer', async () => {
    const { pager } = await pagerOf(manyFrame(250));
    const api = statusApi(allSeen, 3000);
    const lp = loaded(pager);
    lp.show(api, '7d');
    scan(lp, pager);
    await advance(2000);
    expect(api.calls).toHaveLength(1);
    await advance(999);
    expect(api.calls).toHaveLength(1);
    await advance(1);
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]?.at).toBe(3000);
  });

  it('baseline switch: the flying answer is kept under its baseline; the next waits', async () => {
    const { pager } = await pagerOf(manyFrame(3));
    const api = statusApi();
    const lp = loaded(pager);
    lp.show(api, '7d');
    scan(lp, pager);
    expect(api.calls).toHaveLength(1);
    await advance(50);
    lp.show(api, 'prev');
    expect(lp.statuses('7d').phase).toBe('checking');
    await advance(50);
    expect(lp.statuses('7d').statuses.size).toBe(3);
    expect(lp.statuses('7d').pending).toBe(0);
    expect(lp.statuses('prev').statuses.size).toBe(0);
    expect(lp.statuses('prev').pending).toBe(3);
    expect(api.calls).toHaveLength(1);
    await advance(1899);
    expect(api.calls).toHaveLength(1);
    await advance(1);
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]?.req.baseline).toBe('prev');
    expect(api.calls[1]?.at).toBe(2000);
  });

  it('statuses: recorded per template; an empty baseline makes all seen and ends calls', async () => {
    const { pager } = await pagerOf(manyFrame(3));
    const order: PatternStatus[] = ['new', 'seen', 'unverified'];
    const api = statusApi(() => statusesResult(order));
    const lp = loaded(pager);
    lp.show(api, '7d');
    scan(lp, pager);
    await advance(100);
    const s = lp.statuses('7d');
    expect(s.phase).toBe('idle');
    expect([...s.statuses.entries()]).toEqual([
      [tpl(2), 'new'],
      [tpl(1), 'seen'],
      [tpl(0), 'unverified'],
    ]);
    expect(s.unverified).toBe(1);
    expect(s.pending).toBe(0);
    expect(s.baselineEmpty).toBe(false);

    const two = await pagerOf(manyFrame(3));
    const api2 = statusApi(() => statusesResult(['seen', 'seen', 'seen'], { baselineEmpty: true }));
    const lp2 = loaded(two.pager);
    lp2.show(api2, '7d');
    scan(lp2, two.pager);
    await advance(100);
    expect(lp2.statuses('7d').baselineEmpty).toBe(true);
    await loadTail(two.pager, two.logs, linesFrame(['late one', 'late two'], at(12, 40)), null);
    scan(lp2, two.pager);
    await advance(5000);
    scan(lp2, two.pager);
    expect(api2.calls).toHaveLength(1);
    const s2 = lp2.statuses('7d');
    expect(s2.baselineEmpty).toBe(true);
    expect(s2.pending).toBe(0);
    expect([...s2.statuses.values()]).toEqual(['seen', 'seen', 'seen', 'seen', 'seen']);
  });

  it('failure: a rejection, another kind, another length; Retry keeps the 2 s rule', async () => {
    const answers: Answer[] = [
      () => new ApiError('timeout', 'timed out'),
      () => patternsR(),
      (req) => statusesResult((req.templates ?? []).slice(1).map(() => 'seen')),
    ];
    for (const answer of answers) {
      vi.setSystemTime(0);
      const { pager } = await pagerOf(manyFrame(200));
      const api = statusApi(answer);
      const lp = loaded(pager);
      lp.show(api, '7d');
      scan(lp, pager);
      await advance(100);
      const s = lp.statuses('7d');
      expect(s.phase).toBe('error');
      expect(s.statuses.size).toBe(0);
      await advance(400);
      expect(api.calls).toHaveLength(1);
      lp.retry('7d');
      expect(lp.statuses('7d').phase).toBe('idle');
      await advance(1499);
      expect(api.calls).toHaveLength(1);
      await advance(1);
      expect(api.calls).toHaveLength(2);
      expect(api.calls[1]?.at).toBe(2000);
      expect(api.calls[1]?.req.templates).toHaveLength(200);
      pager.dispose();
    }
  });

  it('failed: kept through the Retry wait and flight; cleared by a success, set again by a failure', async () => {
    const { pager } = await pagerOf(manyFrame(250));
    let fail = false;
    const api = statusApi((req) => (fail ? new ApiError('timeout', 'timed out') : allSeen(req)));
    const lp = loaded(pager);
    lp.show(api, '7d');
    scan(lp, pager);
    await advance(100);
    expect(lp.statuses('7d').failed).toBe(false);
    fail = true;
    await advance(1900);
    expect(api.calls).toHaveLength(2);
    await advance(100);
    expect(lp.statuses('7d').phase).toBe('error');
    expect(lp.statuses('7d').failed).toBe(true);
    // Retry: waiting for the 2 s gap, then in flight, `failed` holds.
    fail = false;
    lp.retry('7d');
    expect(lp.statuses('7d').phase).toBe('idle');
    expect(lp.statuses('7d').failed).toBe(true);
    await advance(1800);
    expect(api.calls).toHaveLength(2);
    expect(lp.statuses('7d').failed).toBe(true);
    await advance(100);
    expect(api.calls).toHaveLength(3);
    expect(lp.statuses('7d').phase).toBe('checking');
    expect(lp.statuses('7d').failed).toBe(true);
    await advance(100);
    expect(lp.statuses('7d').phase).toBe('idle');
    expect(lp.statuses('7d').failed).toBe(false);
    expect(lp.statuses('7d').pending).toBe(0);
  });

  it('failed again: a retry that fails brings the error back', async () => {
    const { pager } = await pagerOf(manyFrame(3));
    const api = statusApi(() => new ApiError('timeout', 'timed out'));
    const lp = loaded(pager);
    lp.show(api, '7d');
    scan(lp, pager);
    await advance(100);
    expect(lp.statuses('7d').phase).toBe('error');
    lp.retry('7d');
    expect(lp.statuses('7d').failed).toBe(true);
    await advance(2000);
    expect(api.calls).toHaveLength(2);
    expect(lp.statuses('7d').phase).toBe('error');
    expect(lp.statuses('7d').failed).toBe(true);
  });

  it('failed, its batch evicted: Retry clears it with no request', async () => {
    /** `tpl(from)` … `tpl(to − 1)`, each on `n` lines. */
    const jobs = (from: number, to: number, n: number, atMs: number): LogFrame => {
      const lines: string[] = [];
      for (let i = from; i < to; i++) for (let j = 0; j < n; j++) lines.push(tpl(i));
      return linesFrame(lines, atMs);
    };
    // Page 0: the second batch (50 of 1 line); page 1: the first (200 of 2 lines).
    const { pager, logs } = await pagerOf(jobs(200, 250, 1, at(12, 5)), { entries: 450 });
    await loadTail(pager, logs, jobs(0, 200, 2, at(12, 20)), 'c2');
    let fail = false;
    const api = statusApi((req) =>
      fail
        ? new ApiError('timeout', 'timed out')
        : statusesResult((req.templates ?? []).map((t) => (t === tpl(0) ? 'new' : 'seen'))),
    );
    const lp = loaded(pager);
    lp.show(api, '7d');
    scan(lp, pager);
    await advance(100);
    expect(lp.statuses('7d').statuses.get(tpl(0))).toBe('new');
    fail = true;
    await advance(2000);
    expect(api.calls).toHaveLength(2);
    expect(lp.statuses('7d').phase).toBe('error');
    // Page 2 (known templates) evicts page 0: the failed batch's templates are gone.
    await loadTail(pager, logs, jobs(1, 2, 50, at(12, 40)), null);
    expect(pager.buffer.headPage).toBe(1);
    scan(lp, pager);
    expect(lp.statuses('7d').phase).toBe('error');
    expect(lp.statuses('7d').failed).toBe(true);
    lp.retry('7d');
    const s = lp.statuses('7d');
    expect(s.phase).toBe('idle');
    expect(s.failed).toBe(false);
    expect(s.pending).toBe(0);
    await advance(5000);
    expect(api.calls).toHaveLength(2);
  });

  it('new pages: the next batch is exactly their new templates', async () => {
    const { pager, logs } = await pagerOf(manyFrame(3));
    const api = statusApi();
    const lp = loaded(pager);
    lp.show(api, '7d');
    scan(lp, pager);
    await advance(100);
    await loadTail(
      pager,
      logs,
      linesFrame(['order shipped', tpl(0), 'order lost'], at(12, 40)),
      null,
    );
    scan(lp, pager);
    await advance(2000);
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]?.req.templates).toEqual(['order lost', 'order shipped']);
  });

  it('freed status: an evicted template loses its status and is asked again when re-held', async () => {
    const A = 'alpha failed';
    const { pager, logs } = await pagerOf(linesFrame([A, 'bravo done'], at(12, 5)), {
      entries: 2,
    });
    const api = statusApi((req) =>
      statusesResult((req.templates ?? []).map((t) => (t === A ? 'new' : 'seen'))),
    );
    const lp = loaded(pager);
    lp.show(api, '7d');
    scan(lp, pager);
    await advance(100);
    expect(lp.statuses('7d').statuses.get(A)).toBe('new');
    // Page 1 evicts page 0.
    await loadTail(pager, logs, linesFrame(['charlie up', 'delta down'], at(12, 25)), null);
    expect(pager.buffer.headPage).toBe(1);
    expect(lp.statuses('7d').statuses.has(A)).toBe(false);
    scan(lp, pager);
    await advance(2000);
    expect(api.calls).toHaveLength(2);
    await advance(100);
    // Page 0 again at the head: page 1 is evicted.
    void pager.loadHead();
    await settled(
      logs.resolve(
        logs.calls.length - 1,
        streamsResult(linesFrame([A, 'bravo done'], at(12, 5)), 'c1'),
      ),
    );
    expect(pager.buffer.headPage).toBe(0);
    scan(lp, pager);
    await advance(2000);
    expect(api.calls).toHaveLength(3);
    expect(api.calls[2]?.req.templates).toContain(A);
  });

  it('dispose: the call is aborted, nothing changes after, the pager listener is dropped', async () => {
    const { pager } = await pagerOf(manyFrame(3));
    const unsubscribed = vi.fn();
    const subscribe = pager.subscribe;
    pager.subscribe = (l) => {
      const off = subscribe(l);
      return () => {
        unsubscribed();
        off();
      };
    };
    const api = statusApi(() => null);
    const lp = loaded(pager);
    lp.show(api, '7d');
    scan(lp, pager);
    expect(api.calls).toHaveLength(1);
    const version = lp.version;
    pager.dispose();
    expect(api.calls[0]?.signal?.aborted).toBe(true);
    await advance(5000);
    expect(lp.statuses('7d').phase).toBe('checking');
    expect(lp.version).toBe(version);
    expect(unsubscribed).toHaveBeenCalledTimes(1);
    expect(pager.patterns.loaded(() => new LoadedPatterns(pager))).toBeNull();
    expect(api.calls).toHaveLength(1);
  });
});
