import { describe, expect, it } from 'vitest';
import { ApiError, isApiError } from '../api/types';
import { planRangeView } from '../boards/rangeView';
import {
  ONE_BUCKET,
  bucketsPerRequest,
  drain,
  fn,
  gridResult,
  scriptedRange,
  type FnSeries,
  type RangeCall,
  type ScriptedRange,
} from '../test/rangeApi';
import { bucketLastMs, bucketStartMs } from './buckets';
import { createScheduler, fixedLimits, type Limits } from './rangeScheduler';
import {
  ASSEMBLY_BYTES,
  CONTEXT_QUIET_MS,
  LADDER_IDLE_MS,
  LEASE_MS,
  PREFETCH_MAX_AGE_MS,
  STORE_BYTES,
  StoreBypass,
  createRangeStore,
  familyKey,
  stitch,
  type RangeStore,
  type RangeView,
  type StoreDeps,
} from './rangeStore';

const H = 3_600_000;
const STEP = 15_000;
/** One bucket at the 15 s step: 256 × 15 s. */
const B = 3_840_000;
const FAR = 1_000 * B;
/** The bucket at the 15 s step that holds `t`. */
const bucketOfMs = (t: number) => Math.floor(t / B);

interface ViewOpts {
  readonly fromMs: number;
  readonly toMs: number;
  readonly line?: boolean;
  readonly epoch?: number;
  readonly anchorMs?: number;
  readonly scope?: string;
  readonly text?: string;
  readonly widthPx?: number;
  readonly minMs?: number;
  readonly scrapeMs?: number;
  readonly filters?: string;
}

function view(o: ViewOpts): RangeView {
  const v = planRangeView({
    tenant: 'demo',
    scope: o.scope ?? 'A',
    text: o.text ?? 'up',
    vars: '[]',
    rate: true,
    line: o.line ?? false,
    ...(o.filters === undefined ? {} : { filters: o.filters }),
    ...(o.minMs === undefined ? {} : { minMs: o.minMs }),
    ...(o.scrapeMs === undefined ? {} : { scrapeMs: o.scrapeMs }),
    window: { fromMs: o.fromMs, toMs: o.toMs },
    // 600 CSS px: 1 200 points (two per px).
    widthPx: o.widthPx ?? 600,
    epoch: o.epoch ?? 0,
    anchorMs: o.anchorMs ?? FAR,
  });
  if (v === null) throw new Error('no view');
  return v;
}

/** `lengths`: one bucket per request, unless a test needs its run in one. */
function setup(lengths: StoreDeps['lengths'] = ONE_BUCKET, nowStart = 1_000_000) {
  const api = scriptedRange();
  const clock = { t: nowStart };
  const store = createRangeStore({
    api,
    scheduler: createScheduler(),
    now: () => clock.t,
    lengths,
  });
  store.observeScope('demo', { epoch: 'A', seq: 1 }, clock.t);
  return { api, clock, store };
}

const A1 = { epoch: 'A', seq: 1 };
/** The calls at the view's 15 s step (Part B's ladder runs at its own). */
const fine = (api: { calls: readonly { req: { stepMs?: number } }[] }) =>
  api.calls.filter((c) => c.req.stepMs === STEP);
const keys = (r: { series: readonly { labels: Readonly<Record<string, string>> }[] }) =>
  r.series.map((s) => Object.values(s.labels).join(','));

/** W1: buckets 10 (visible) with flanks 9 and 11 (§4.1). */
const W1 = { fromMs: 10 * B, toMs: 10 * B + H };

describe('rangeStore assembly (#304 §4.4)', () => {
  it('assemble one segment', async () => {
    const { api, store } = setup();
    const v = view(W1);
    expect(v.visible).toEqual({ k0: 10, k1: 11 });
    const p = store.load('o', v);
    await drain();
    expect(api.calls).toHaveLength(1);
    const c = api.calls[0];
    expect(c?.req.stepMs).toBe(STEP);
    expect(c?.req.fromMs).toBe(bucketStartMs(10, STEP));
    expect(c?.req.toMs).toBe(bucketLastMs(10, STEP));
    const r = c?.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    const a = await p;
    // A copy: the segment holds only what the answer replaced (#811).
    expect(a.held.series).toEqual(r?.series);
    expect(a.fit).toEqual({ fromMs: v.grid.startMs, toMs: v.grid.endMs });
    expect(a.visible.startMs).toBe(v.grid.startMs);
    expect(a.visible.endMs).toBe(v.grid.endMs);
    expect(a.visible.series[0]?.timestamps.length).toBe(241);
  });

  it('assemble stitched', () => {
    const g1 = { startMs: 0, endMs: bucketLastMs(2, STEP), stepMs: STEP };
    const g2 = { startMs: bucketStartMs(3, STEP), endMs: bucketLastMs(4, STEP), stepMs: STEP };
    const r1 = gridResult(g1, 'up', { series: [fn({ s: 'A' }, (t) => t / 1000)] });
    const r2 = gridResult(g2, 'up', {
      series: [fn({ s: 'A' }, (t) => t / 1000), fn({ s: 'B' }, () => 7)],
    });
    const held = stitch(
      [
        { k0: 0, k1: 3, result: r1 },
        { k0: 3, k1: 5, result: r2 },
      ],
      0,
      5,
      STEP,
    );
    expect(held.series).toHaveLength(2);
    const [a, b] = held.series;
    expect(a?.timestamps.length).toBe(1280);
    expect(a?.timestamps).toBe(b?.timestamps);
    expect(a?.values[768]).toBe(r2.series[0]?.values[0]);
    expect(a?.timestamps[768]).toBe(r2.series[0]?.timestamps[0]);
    expect(Array.from(b?.values.subarray(0, 768) ?? []).every(Number.isNaN)).toBe(true);
    expect(b?.values[768]).toBe(7);
    const mb = held.absent?.[1];
    expect(mb?.subarray(0, 768).every((x) => x === 1)).toBe(true);
    expect(mb?.subarray(768).every((x) => x === 0)).toBe(true);
    expect(held.absent?.[0] ?? null).toBeNull();
  });

  it('presence across a seam', async () => {
    const { api, store } = setup();
    const v = view({ ...W1, line: true });
    expect(v.flanks).toEqual([
      { k0: 9, k1: 10 },
      { k0: 11, k1: 12 },
    ]);
    const P = fn({ s: 'P' }, () => NaN);
    const Q = fn({ s: 'Q' }, (t) => (t < 10 * B ? 1 : null));
    const F = fn({ s: 'F' }, (t) => (t >= 11 * B ? 2 : null));
    const answer = (from: number, to: number) => ({
      series: [P, Q, F].filter((s) => {
        for (let t = from; t <= to; t += STEP) if (s.at(t) !== null) return true;
        return false;
      }),
      scope: A1,
    });
    api.auto = (c) => answer(c.req.fromMs, c.req.toMs);
    store.retain('o', v);
    const a = await store.load('o', v);
    await drain();
    expect(fine(api)).toHaveLength(3);
    const now = store.peek(v);
    expect(now).not.toBeNull();
    expect(keys(now?.visible ?? a.visible)).toEqual(['P']);
    expect(keys(now?.held ?? a.held).sort()).toEqual(['F', 'P', 'Q']);
    // Pan one window right: F is in the visible slice now.
    const panned = view({ fromMs: W1.fromMs + H, toMs: W1.toMs + H, line: true });
    const p2 = store.peek(panned);
    expect(p2).not.toBeNull();
    expect(keys(p2?.visible ?? a.visible).sort()).toEqual(['F', 'P']);
  });

  it('completeness merge', async () => {
    const { api, store } = setup();
    const v0 = view(W1);
    const p0 = store.load('o', v0);
    await drain();
    api.calls[0]?.respond({
      series: [fn({ a: '1' }, () => 1)],
      scope: A1,
      completeness: { truncated: true, warnings: ['w1'], queryId: 'q1' },
    });
    await p0;
    const v = view({ fromMs: 10 * B + B / 2, toMs: 11 * B + B / 2 });
    expect(v.visible).toEqual({ k0: 10, k1: 12 });
    const p = store.load('o', v);
    await drain();
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]?.req.fromMs).toBe(bucketStartMs(11, STEP));
    api.calls[1]?.respond({
      series: [fn({ a: '1' }, () => 1)],
      scope: A1,
      completeness: { warnings: ['w2'], queryId: 'q2' },
    });
    const a = await p;
    expect(a.visible.completeness.truncated).toBe(true);
    expect(a.visible.completeness.warnings).toEqual(['w1', 'w2']);
    expect(a.visible.completeness.queryId).toBe('q2');
  });
});

describe('rangeStore freshness (#304 §4.3)', () => {
  const A0 = 20 * B + 3_000_000;
  const live = (dt: number, epoch = 0) =>
    view({ fromMs: A0 - H + dt, toMs: A0 + dt, anchorMs: A0 + dt, epoch });

  it('freshness and stale spans', async () => {
    const { api, store } = setup();
    api.auto = () => ({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    const v1 = live(0);
    expect(v1.visible).toEqual({ k0: 19, k1: 21 });
    await store.load('o', v1);
    // One request per bucket, newest first.
    expect(api.calls.map((c) => c.req.fromMs)).toEqual([
      bucketStartMs(20, STEP),
      bucketStartMs(19, STEP),
    ]);
    expect(store.staleSpans(v1)).toBe('[]');

    // A relative refresh 5 s later: only the volatile bucket 20 refetches.
    const v2 = live(5_000);
    expect(store.peek(v2)).not.toBeNull();
    expect(JSON.parse(store.staleSpans(v2))).toEqual([
      { fromMs: bucketStartMs(20, STEP), toMs: bucketLastMs(20, STEP) },
    ]);
    api.auto = null;
    const p2 = store.load('o', v2);
    await drain();
    expect(api.calls).toHaveLength(3);
    expect(api.calls[2]?.req.fromMs).toBe(bucketStartMs(20, STEP));
    expect(api.calls[2]?.req.toMs).toBe(bucketLastMs(20, STEP));
    api.calls[2]?.respond({ series: [fn({ a: '1' }, () => 2)], scope: A1 });
    await p2;
    expect(store.staleSpans(v2)).toBe('[]');

    // Refresh now (epoch + 1): every held span is stale until the refetch lands.
    const v3 = live(5_000, 1);
    expect(JSON.parse(store.staleSpans(v3))).toEqual([
      { fromMs: bucketStartMs(19, STEP), toMs: bucketLastMs(20, STEP) },
    ]);
    let done = false;
    const p3 = store.load('o', v3).then((a) => {
      done = true;
      return a;
    });
    await drain();
    expect(done).toBe(false);
    expect(api.calls).toHaveLength(5);
    for (const c of api.open()) c.respond({ series: [fn({ a: '1' }, () => 3)], scope: A1 });
    await p3;
    expect(store.staleSpans(v3)).toBe('[]');

    // A pan within the held buckets: nothing stale, nothing fetched.
    const v4 = view({
      fromMs: A0 - H - 1_800_000 + 5_000,
      toMs: A0 - 1_800_000 + 5_000,
      anchorMs: A0 + 5_000,
      epoch: 1,
    });
    expect(store.staleSpans(v4)).toBe('[]');
    await store.load('o', v4);
    expect(api.calls).toHaveLength(5);
  });

  // #561: N rapid Refresh nows on an absolute line view, as the panel run drives the store: the
  // shell's refetch loads the previous epoch's view (it waits on the request in flight, sending
  // none), then the new view is retained and loaded with that load superseded. Each epoch sends
  // one visible-run request that cancels the previous one; the last is answered, the flanks follow,
  // and no visible-run request comes after it.
  it('rapid refresh epochs end on one answered visible-run request', async () => {
    const { api, store } = setup();
    const at = (epoch: number) => view({ ...W1, line: true, epoch });
    const visibleRuns = () =>
      api.calls.filter(
        (c) => c.req.stepMs === STEP && c.req.fromMs <= W1.fromMs && c.req.toMs >= W1.toMs,
      );
    api.auto = () => ({ series: [fn({ a: '1' }, () => 0)], scope: A1 });
    store.retain('o', at(0));
    await store.load('o', at(0));
    await drain(8);
    expect(store.fresh(at(0))).toBe(true);
    api.auto = null;
    const cold = visibleRuns().length;
    const N = 5;
    let panel = new AbortController();
    let last: Promise<unknown> = Promise.resolve();
    for (let k = 1; k <= N; k++) {
      // The click: the run in flight is cancelled, the shell refetches the previous view.
      panel.abort();
      const shell = new AbortController();
      void store.load('o', at(k - 1), shell.signal).catch(() => undefined);
      await drain();
      expect(visibleRuns().length - cold).toBe(k - 1);
      // The render: the new view is retained and loaded, superseding the shell's load.
      store.retain('o', at(k));
      shell.abort();
      panel = new AbortController();
      last = store.load('o', at(k), panel.signal);
      void last.catch(() => undefined);
      await drain();
      expect(visibleRuns().length - cold).toBe(k);
    }
    const runs = visibleRuns().slice(cold);
    expect(runs.map((c) => c.signal?.aborted === true)).toEqual([
      ...Array.from({ length: N - 1 }, () => true),
      false,
    ]);
    runs.at(-1)?.respond({ series: [fn({ a: '1' }, () => N)], scope: A1 });
    await last;
    expect(store.fresh(at(N))).toBe(true);
    // The flanks (and the ladder) of the last epoch follow; no visible-run request does.
    const after = api.calls.length;
    api.auto = () => ({ series: [fn({ a: '1' }, () => N)], scope: A1 });
    await drain(8);
    expect(api.calls.length).toBeGreaterThan(after);
    expect(visibleRuns().slice(cold)).toHaveLength(N);
    expect(store.staleSpans(at(N))).toBe('[]');
  });

  it('cancelled response discarded', async () => {
    const { api, store } = setup();
    api.ignoreAbort = true;
    const a = view(W1);
    store.retain('o', a);
    void store.load('o', a).catch(() => undefined);
    await drain();
    expect(api.calls).toHaveLength(1);
    store.retain('o', view({ fromMs: 50 * B, toMs: 50 * B + H }));
    expect(api.calls[0]?.signal?.aborted).toBe(true);
    api.calls[0]?.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    await drain();
    expect(store.stats().bytes).toBe(0);
    expect(store.peek(a)).toBeNull();
  });

  it('reverse-order refresh', async () => {
    const { api, store } = setup(bucketsPerRequest(2));
    const v1 = live(0);
    const v2 = view({ fromMs: A0 - H + B, toMs: A0 + B, anchorMs: A0 + B });
    expect(v2.visible).toEqual({ k0: 20, k1: 22 });
    store.retain('o1', v1);
    store.retain('o2', v2);
    const p1 = store.load('o1', v1);
    const p2 = store.load('o2', v2);
    await drain();
    expect(api.calls).toHaveLength(2);
    const [c1, c2] = api.calls;
    c2?.respond({ series: [fn({ a: '1' }, () => 2)], scope: A1 });
    await p2;
    c1?.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    await p1;
    const a = store.peek(v1);
    const s = a?.held.series[0];
    const at = (t: number) => s?.values[(t - (a?.held.startMs ?? 0)) / STEP];
    expect(at(bucketStartMs(19, STEP))).toBe(1);
    expect(at(bucketStartMs(20, STEP))).toBe(2);
    expect(at(bucketLastMs(20, STEP))).toBe(2);
  });
});

describe('rangeStore scope (#304 §4.5, ADR-0038)', () => {
  const both: FnSeries[] = [fn({ team: 'a' }, () => 1), fn({ team: 'b' }, () => 2)];

  it('scope narrowed in session', async () => {
    const { api, store } = setup();
    api.auto = () => ({ series: both, scope: A1 });
    const v = view({ ...W1, line: true });
    store.retain('o', v);
    await store.load('o', v);
    await drain();
    expect(fine(api)).toHaveLength(3);
    api.auto = null;
    // The server narrows; a pan before any response paints the cached A data (within the lease).
    const pan = view({ fromMs: W1.fromMs + H, toMs: W1.toMs + H, line: true });
    const cached = store.peek(pan);
    expect(cached).not.toBeNull();
    expect(keys(cached?.visible ?? { series: [] }).sort()).toEqual(['a', 'b']);
    store.retain('o', pan);
    await drain();
    const flank = api.open().at(-1);
    expect(flank).toBeDefined();
    let events = 0;
    store.subscribe('demo', () => {
      events++;
    });
    flank?.respond({ series: [both[0] as FnSeries], scope: { epoch: 'B', seq: 2 } });
    await drain();
    expect(events).toBeGreaterThan(0);
    expect(store.scopeOf('demo')).toBe('B');
    expect(store.peek(pan)).toBeNull();
    expect(store.stats().bytes).toBe(0);
    const again = view({ fromMs: W1.fromMs + H, toMs: W1.toMs + H, line: true, scope: 'B' });
    expect(store.peek(again)).toBeNull();
  });

  it('scope lease', async () => {
    const { api, clock, store } = setup();
    api.auto = () => ({ series: both, scope: A1 });
    const v = view({ ...W1, line: true });
    store.retain('o', v);
    await store.load('o', v);
    await drain();
    expect(fine(api)).toHaveLength(3);
    api.auto = null;
    clock.t += LEASE_MS + 1;
    expect(store.leaseValid('demo')).toBe(false);
    const pan = view({ fromMs: W1.fromMs + H, toMs: W1.toMs + H, line: true });
    expect(store.peek(pan)).toBeNull();
    store.retain('o', pan);
    const p = store.load('o', pan);
    await drain();
    // The newest at once, the other behind it.
    const visible = api.open();
    expect(visible.map((c) => c.req.priority)).toEqual(['high', 'auto']);
    expect(visible).toHaveLength(2);
    expect(visible[0]?.req.toMs).toBe(bucketLastMs(pan.visible.k1 - 1, STEP));
    expect(visible[1]?.req.fromMs).toBe(bucketStartMs(pan.visible.k0, STEP));
    for (const c of visible) c.respond({ series: both, scope: A1 });
    const a = await p;
    expect(store.leaseValid('demo')).toBe(true);
    // The renewed lease serves the held flanks again.
    expect(a.held.startMs).toBeLessThan(pan.grid.startMs);
  });

  it('scope no rollback', async () => {
    const { api, store } = setup();
    store.observeScope('demo', { epoch: 'B', seq: 2 }, 1_000_000);
    expect(store.scopeOf('demo')).toBe('B');
    const v = view({ ...W1, scope: 'B' });
    const p = store.load('o', v);
    await drain();
    api.calls[0]?.respond({ series: both, scope: { epoch: 'B', seq: 2 } });
    await p;
    const bytes = store.stats().bytes;
    expect(bytes).toBeGreaterThan(0);
    // A stale bootstrap render with A.
    store.observeScope('demo', A1, 1_000_001);
    expect(store.scopeOf('demo')).toBe('B');
    expect(store.stats().bytes).toBe(bytes);
    // A late response with A after B: ignored, its data discarded.
    const w = view({ fromMs: 30 * B, toMs: 30 * B + H, scope: 'B' });
    const pw = store.load('o', w);
    await drain();
    api.calls[1]?.respond({ series: [fn({ team: 'c' }, () => 3)], scope: A1 });
    await drain();
    expect(store.scopeOf('demo')).toBe('B');
    expect(store.peek(w)).toBeNull();
    api.open()[0]?.respond({ series: both, scope: { epoch: 'B', seq: 2 } });
    const a = await pw;
    expect(keys(a.visible).sort()).toEqual(['a', 'b']);
  });

  it('scope denied', async () => {
    const { api, store } = setup();
    api.auto = () => ({ series: both, scope: A1 });
    const v = view(W1);
    await store.load('o', v);
    expect(store.peek(v)).not.toBeNull();
    let dropped = 0;
    store.subscribe('demo', () => {
      dropped++;
    });
    api.auto = null;
    const w = view({ fromMs: 30 * B, toMs: 30 * B + H });
    const p = store.load('o', w);
    await drain();
    api.calls[1]?.reject(new ApiError('scopeDenied', 'data scope denied'));
    await expect(p).rejects.toBeInstanceOf(ApiError);
    expect(dropped).toBeGreaterThan(0);
    expect(store.peek(v)).toBeNull();
    expect(store.stats().bytes).toBe(0);
  });
});

describe('rangeStore memory (#304 §4.2, §4.7)', () => {
  it('a part with more series than a view takes isn’t held, and stops no view that takes them all', async () => {
    const { api, store } = setup();
    const board = view(W1);
    const v = { ...board, most: { k: 2, by: 'mean' } as const };
    const all = [1, 2, 3].map((i) => fn({ i: String(i) }, () => i));
    const p = store.load('o', v);
    await drain();
    expect(api.calls[0]?.req.top).toEqual(v.most);
    const top = { k: 2, by: 'mean', series: 3, partial: false } as const;
    api.calls[0]?.respond({ series: all.slice(1), scope: A1, top });
    await expect(p).rejects.toBeInstanceOf(StoreBypass);
    expect(store.bypassed(v)).toBe(true);
    expect(store.peek(v)).toBeNull();
    // A board's panel of the same query and step.
    expect(store.bypassed(board)).toBe(false);
    const q = store.load('board', board);
    await drain();
    expect(api.calls[1]?.req.top).toBeUndefined();
    api.calls[1]?.respond({ series: all, scope: A1 });
    expect((await q).visible.series).toHaveLength(3);
  });

  it('oversized view bypasses', async () => {
    const { api, store } = setup(bucketsPerRequest(5));
    const v = view({ fromMs: 10 * B, toMs: 10 * B + 1_200 * STEP });
    expect(v.visible.k1 - v.visible.k0).toBe(5);
    const many: FnSeries[] = Array.from({ length: 2_000 }, (_, i) => fn({ i: String(i) }, () => i));
    const p = store.load('o', v);
    await drain();
    api.calls[0]?.respond({ series: many, scope: A1 });
    await expect(p).rejects.toBeInstanceOf(StoreBypass);
    expect(store.bypassed(v)).toBe(true);
    expect(store.stats().bytes).toBe(0);
    await expect(store.load('o', v)).rejects.toBeInstanceOf(StoreBypass);
    expect(api.calls).toHaveLength(1);
  });

  it('many retained panels', async () => {
    const { api, store } = setup(bucketsPerRequest(5));
    // 300 series × 1 280 points ≈ 3 MiB a view; one shared array keeps the test small.
    const labels = Array.from({ length: 300 }, (_, i) => ({ i: String(i) }));
    const series: FnSeries[] = labels.map((l) => fn(l, () => 1));
    api.auto = () => ({ series, scope: A1 });
    let bypassed = 0;
    for (let n = 0; n < 60; n++) {
      const v = view({ fromMs: 10 * B, toMs: 10 * B + 1_200 * STEP, text: `up{n="${String(n)}"}` });
      store.retain(`o${String(n)}`, v);
      try {
        await store.load(`o${String(n)}`, v);
      } catch (e) {
        expect(e).toBeInstanceOf(StoreBypass);
        bypassed++;
      }
      const st = store.stats();
      expect(st.bytes).toBeLessThanOrEqual(STORE_BYTES);
      expect(st.assemblyBytes).toBeLessThanOrEqual(ASSEMBLY_BYTES);
    }
    expect(bypassed).toBeGreaterThan(0);
    expect(store.stats().pinnedBytes).toBeLessThanOrEqual(STORE_BYTES);
  });
});

describe('rangeStore ranks and ladder (#304 Part B §4.1)', () => {
  function timers() {
    let now = 0;
    const q: { at: number; f: () => void; id: number }[] = [];
    let id = 0;
    return {
      set(f: () => void, ms: number) {
        q.push({ at: now + ms, f, id: ++id });
        return id;
      },
      clear(h: unknown) {
        const i = q.findIndex((x) => x.id === h);
        if (i >= 0) q.splice(i, 1);
      },
      advance(ms: number) {
        now += ms;
        for (const x of q.filter((y) => y.at <= now)) {
          q.splice(q.indexOf(x), 1);
          x.f();
        }
      },
    };
  }

  /** `SIX`'s coarse pass (2 buckets of 60 s) and its fine pass (6 of 15 s) in one request each. */
  const SIX_RUNS = {
    ...ONE_BUCKET,
    buckets: (stepMs: number) => (stepMs === STEP ? 6 : stepMs === 60_000 ? 2 : 1),
  };

  function setupB(
    context: 'eager' | 'gated' = 'eager',
    limits?: Limits,
    lengths: StoreDeps['lengths'] = ONE_BUCKET,
    now: () => number = () => 1_000_000,
  ) {
    const api = scriptedRange();
    const t = timers();
    const store: RangeStore = createRangeStore({
      api,
      scheduler: createScheduler(limits === undefined ? undefined : fixedLimits(limits)),
      now,
      timers: t,
      context,
      random: () => 0,
      lengths,
    });
    store.observeScope('demo', A1, 1_000_000);
    return { api, t, store };
  }
  const SIX = { fromMs: 100 * B, toMs: 100 * B + 6 * H, line: true };

  it('ranks never regress', async () => {
    const { api, store } = setupB();
    api.auto = (c) => ({
      series: [fn({ a: '1' }, () => (c.req.stepMs === STEP ? 1 : 9))],
      scope: A1,
    });
    const v = view(W1);
    await store.load('o', v);
    const a = store.peek(v);
    expect(a?.rank).toBe(1);
    // A late coarse response of the same family lands.
    const coarse = view({ ...W1, widthPx: 150 });
    await store.load('o2', coarse);
    const b = store.peek(v);
    expect(b?.rank).toBe(1);
    expect(b?.held.series).toBe(a?.held.series);
  });

  it('coarse then fine after 120 ms', async () => {
    const { api, t, store } = setupB('eager', undefined, SIX_RUNS);
    const v = view(SIX);
    store.retain('o', v);
    void store.load('o', v).catch(() => undefined);
    await drain();
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]?.req.stepMs).toBe(60_000);
    expect(api.calls[0]?.req.priority).toBe('high');
    t.advance(119);
    await drain();
    expect(api.calls).toHaveLength(1);
    t.advance(1);
    await drain();
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]?.req.stepMs).toBe(STEP);
    expect(api.calls[1]?.req.priority).toBe('auto');
    api.calls[0]?.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    await drain();
    expect(store.peekFilled(v)?.rank).toBe(0);
  });

  it('a failed coarse pass fails the load at once', async () => {
    const { api, store } = setupB('eager', undefined, SIX_RUNS);
    const v = view(SIX);
    store.retain('o', v);
    const p = store.load('o', v);
    await drain();
    expect(api.calls[0]?.req.stepMs).toBe(60_000);
    api.calls[0]?.reject(new ApiError('network', 'down'));
    // Before the 120 ms debounce: no fine pass, the load rejected with the coarse error.
    await expect(p).rejects.toBeInstanceOf(ApiError);
    expect(api.calls.filter((c) => c.req.stepMs === STEP)).toHaveLength(0);
  });

  describe('unit:busy-retry', () => {
    const busy = () => new ApiError('busy', 'too many queries');

    it('asks again for the refused part, and the view completes at one step', async () => {
      const { api, t, store } = setupB();
      const v = view(W1);
      store.retain('o', v);
      const p = store.load('o', v);
      await drain();
      api.calls[0]?.reject(busy());
      await drain();
      expect(api.calls).toHaveLength(1);
      t.advance(499);
      await drain();
      expect(api.calls).toHaveLength(1);
      t.advance(1);
      await drain();
      expect(api.calls).toHaveLength(2);
      expect(api.calls[1]?.req).toMatchObject({
        fromMs: api.calls[0]?.req.fromMs,
        toMs: api.calls[0]?.req.toMs,
        stepMs: STEP,
      });
      api.calls[1]?.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
      expect((await p).rank).toBe(1);
    });

    it('gives up after three more tries with the refusal', async () => {
      const { api, t, store } = setupB();
      const v = view(W1);
      store.retain('o', v);
      const p = store.load('o', v);
      const failed = expect(p).rejects.toSatisfy((e: unknown) => isApiError(e, 'busy'));
      for (const [i, wait] of [500, 1_000, 2_000, 0].entries()) {
        await drain();
        expect(api.calls).toHaveLength(i + 1);
        api.calls[i]?.reject(busy());
        await drain();
        t.advance(wait);
      }
      await failed;
      expect(api.calls).toHaveLength(4);
    });

    it('waits as long as the server asks, at most five seconds', async () => {
      for (const [retryAfter, wait] of [
        ['3', 3_000],
        ['60', 5_000],
        ['x', 500],
      ] as const) {
        const { api, t, store } = setupB();
        const v = view(W1);
        store.retain('o', v);
        void store.load('o', v).catch(() => undefined);
        await drain();
        api.calls[0]?.reject(new ApiError('busy', 'busy', { detail: { hint: { retryAfter } } }));
        await drain();
        t.advance(wait - 1);
        await drain();
        expect(api.calls).toHaveLength(1);
        t.advance(1);
        await drain();
        expect(api.calls).toHaveLength(2);
      }
    });

    it('does not ask again once the view is gone, though the refusal had headers', async () => {
      const { api, t, store } = setupB();
      const v = view(W1);
      store.retain('o', v);
      // Another panel stays on the board.
      store.retain('other', view({ ...W1, text: 'other' }));
      void store.load('o', v).catch(() => undefined);
      await drain();
      api.calls[0]?.headers();
      api.calls[0]?.reject(busy());
      await drain();
      store.release('o');
      await drain();
      t.advance(6_000);
      await drain();
      expect(api.calls.filter((c) => c.req.query === 'up')).toHaveLength(1);
    });

    it('a refused coarse pass is not sent again, and the fine answer is what counts', async () => {
      const { api, t, store } = setupB('eager', undefined, SIX_RUNS);
      const v = view(SIX);
      store.retain('o', v);
      const p = store.load('o', v);
      await drain();
      api.calls[0]?.reject(busy());
      await drain();
      t.advance(120);
      await drain();
      expect(api.calls.map((c) => c.req.stepMs)).toEqual([60_000, STEP]);
      api.calls[1]?.reject(busy());
      await drain();
      t.advance(500);
      await drain();
      expect(api.calls.map((c) => c.req.stepMs)).toEqual([60_000, STEP, STEP]);
      api.calls[2]?.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
      expect((await p).rank).toBe(1);
    });

    it("a wide panel's coarse pass that is a narrower panel's own run is asked for again", async () => {
      const { api, t, store } = setupB('eager', undefined, SIX_RUNS);
      const wide = view(SIX);
      const narrow = view({ ...SIX, widthPx: 150, line: false });
      expect(narrow.id.stepMs).toBe(60_000);
      store.retain('wide', wide);
      store.retain('narrow', narrow);
      void store.load('wide', wide).catch(() => undefined);
      await drain();
      const p = store.load('narrow', narrow);
      await drain();
      const coarse = () => api.calls.filter((c) => c.req.stepMs === 60_000);
      expect(coarse()).toHaveLength(1);
      coarse()[0]?.reject(busy());
      await drain();
      t.advance(500);
      await drain();
      expect(coarse()).toHaveLength(2);
      coarse()[1]?.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
      expect((await p).rank).toBe(1);
    });

    it('a flank that a pan brought on screen is asked for again', async () => {
      const { api, t, store } = setupB();
      const v = view({ ...W1, line: true });
      store.retain('o', v);
      const p = store.load('o', v);
      await drain();
      t.advance(120);
      await drain();
      for (const c of api.open()) c.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
      await p;
      await drain();
      const flank = api.open().find((c) => c.req.fromMs === bucketStartMs(11, STEP));
      expect(flank).toBeDefined();
      const next = view({ fromMs: 11 * B, toMs: 11 * B + H, line: true });
      store.retain('o', next);
      const q = store.load('o', next);
      await drain();
      flank?.reject(busy());
      await drain();
      t.advance(500);
      await drain();
      const again = api.open().find((c) => c.req.fromMs === bucketStartMs(11, STEP));
      again?.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
      expect((await q).rank).toBe(1);
    });

    it('a refusal tells of a new scope at once', async () => {
      const { api, store } = setupB();
      const v = view(W1);
      store.retain('o', v);
      void store.load('o', v).catch(() => undefined);
      await drain();
      const e = busy();
      e.scope = { epoch: 'B', seq: 2 };
      api.calls[0]?.reject(e);
      await drain();
      expect(store.scopeOf('demo')).toBe('B');
    });

    it("a refusal's scope is confirmed when it came, not when its wait ended", async () => {
      const clock = { t: 1_000_000 };
      const { api, t, store } = setupB('eager', undefined, ONE_BUCKET, () => clock.t);
      const v = view({ ...W1, line: true });
      store.retain('o', v);
      void store.load('o', v).catch(() => undefined);
      await drain();
      t.advance(120);
      await drain();
      const e = busy();
      e.scope = A1;
      const own = api.open().find((c) => c.req.stepMs === STEP);
      expect(own).toBeDefined();
      own?.reject(e);
      await drain();
      // A pan makes the run a flank: its wait ends with the refusal, 10 s later.
      clock.t += 10_000;
      store.retain('o', view({ fromMs: 11 * B, toMs: 11 * B + H, line: true }));
      t.advance(500);
      await drain();
      clock.t = 1_000_000 + LEASE_MS + 1;
      expect(store.leaseValid('demo')).toBe(false);
    });

    it('does not ask again for what is off screen', async () => {
      const { api, t, store } = setupB();
      const v = view({ ...W1, line: true });
      store.retain('o', v);
      const p = store.load('o', v);
      await drain();
      t.advance(120);
      await drain();
      for (const c of [...api.calls]) c.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
      await p;
      await drain();
      const before = api.calls.length;
      const flanks = api.calls.filter((c) => c.req.priority === 'low');
      expect(flanks.length).toBeGreaterThan(0);
      for (const c of flanks) c.reject(busy());
      await drain();
      const after = api.calls.length;
      t.advance(5_000);
      await drain();
      const sent = (cs: readonly RangeCall[]) =>
        cs.map((c) => `${String(c.req.stepMs)}:${String(c.req.fromMs)}`);
      const again = sent(api.calls.slice(after)).filter((x) => sent(flanks).includes(x));
      expect(again).toEqual([]);
      expect(before).toBeGreaterThan(0);
    });
  });

  it('debounce cancels', async () => {
    const { api, t, store } = setupB('eager', undefined, SIX_RUNS);
    const v = view(SIX);
    store.retain('o', v);
    void store.load('o', v).catch(() => undefined);
    await drain();
    t.advance(100);
    store.retain('o', view({ fromMs: 500 * B, toMs: 500 * B + 6 * H, line: true }));
    expect(api.calls[0]?.signal?.aborted).toBe(true);
    t.advance(100);
    await drain();
    expect(api.calls.filter((c) => c.req.stepMs === STEP && c.req.fromMs < 200 * B)).toHaveLength(
      0,
    );
  });

  it('a relative refresh refetches only the visible head: the ladder waits until it is old', async () => {
    const { api, t, store } = setupB();
    api.auto = () => ({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    const A0 = 100 * B + 3_000_000;
    const live = (dt: number) =>
      view({ fromMs: A0 - 6 * H + dt, toMs: A0 + dt, anchorMs: A0 + dt, line: true });
    const v1 = live(0);
    store.retain('o', v1);
    // Cold: the coarse pass, then the fine one after its 120 ms debounce.
    const p1 = store.load('o', v1);
    await drain();
    t.advance(120);
    await p1;
    await drain(12);
    // The visible run, then the ladder's 3× and 9× levels at their own steps.
    expect(api.calls.some((c) => c.req.stepMs !== STEP)).toBe(true);

    // Auto-refresh ticks (30 s, the same epoch): only the visible run's volatile head.
    for (const dt of [30_000, 60_000, 90_000]) {
      const n = api.calls.length;
      const v = live(dt);
      store.retain('o', v);
      await store.load('o', v);
      await drain(12);
      const sent = api.calls.slice(n);
      expect(sent.length).toBeGreaterThan(0);
      for (const c of sent) {
        expect(c.req.stepMs).toBe(STEP);
        expect(c.req.toMs).toBeGreaterThanOrEqual(bucketStartMs(bucketOfMs(A0 + dt), STEP));
      }
    }

    // Older than the prefetch age: the ladder's heads are fetched again in the background.
    const n = api.calls.length;
    const late = live(PREFETCH_MAX_AGE_MS + 30_000);
    store.retain('o', late);
    await store.load('o', late);
    await drain(12);
    expect(api.calls.slice(n).some((c) => c.req.stepMs !== STEP)).toBe(true);
  });

  it('Refresh now on a relative window refetches the visible run, the flanks and the ladder', async () => {
    const { api, t, store } = setupB();
    api.auto = () => ({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    const A0 = 100 * B + 3_000_000;
    const live = (dt: number, epoch: number) =>
      view({ fromMs: A0 - 6 * H + dt, toMs: A0 + dt, anchorMs: A0 + dt, line: true, epoch });
    const v1 = live(0, 0);
    store.retain('o', v1);
    const p1 = store.load('o', v1);
    await drain();
    t.advance(120);
    await p1;
    await drain(12);
    // Refresh now: the window moved (30 s) and the refresh epoch moved with it.
    const n = api.calls.length;
    const v2 = live(30_000, 1);
    store.retain('o', v2);
    await store.load('o', v2);
    await drain(12);
    const sent = api.calls.slice(n);
    const fine = sent.filter((c) => c.req.stepMs === STEP);
    const covers = (k: number) =>
      fine.some(
        (c) => c.req.fromMs <= bucketStartMs(k, STEP) && c.req.toMs >= bucketLastMs(k, STEP),
      );
    // Every visible bucket, settled ones included, and the left flank.
    for (let k = v2.visible.k0; k < v2.visible.k1; k++) expect(covers(k)).toBe(true);
    const left = v2.flanks.find((f) => f.k1 === v2.visible.k0);
    expect(left).toBeDefined();
    for (let k = left?.k0 ?? 0; k < (left?.k1 ?? 0); k++) expect(covers(k)).toBe(true);
    // Both ladder levels at their own steps.
    expect(new Set(sent.filter((c) => c.req.stepMs !== STEP).map((c) => c.req.stepMs)).size).toBe(
      2,
    );
  });

  it('ladder after flanks, cancelled on move', async () => {
    const { api, store } = setupB();
    api.auto = (c) =>
      c.req.stepMs === 30_000 ? null : { series: [fn({ a: '1' }, () => 1)], scope: A1 };
    const v = view({ ...W1, line: true });
    store.retain('o', v);
    await store.load('o', v);
    await drain(8);
    const ladder = api.calls.filter((c) => c.req.stepMs === 30_000);
    expect(ladder).toHaveLength(2);
    for (const c of ladder) expect(c.req.priority).toBe('low');
    store.retain('o', view({ fromMs: 600 * B, toMs: 600 * B + H, line: true }));
    for (const c of ladder) expect(c.signal?.aborted).toBe(true);
  });
  // The context gate (#562): flanks wait for a quiet page, the ladder for an arming gesture.
  type Calls = ScriptedRange['calls'];
  const flankCalls = (cs: Calls) =>
    cs.filter((c) => c.req.priority === 'low' && c.req.stepMs === STEP);
  const ladderCalls = (cs: Calls) =>
    cs.filter((c) => c.req.priority === 'low' && c.req.stepMs !== STEP);
  const answerAll = (api: ScriptedRange) => {
    api.auto = () => ({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
  };
  /** R1's start: a cold line view loaded while a panel query is fetching. */
  async function busyLoad() {
    const b = setupB('gated', undefined, SIX_RUNS);
    answerAll(b.api);
    b.store.setForeground(true);
    const v = view(SIX);
    b.store.retain('o', v);
    const p = b.store.load('o', v);
    await drain();
    b.t.advance(COARSE_DEBOUNCE);
    await p;
    await drain(12);
    return { ...b, v };
  }
  const COARSE_DEBOUNCE = 120;

  it('R1 cold line view: 2 requests while busy', async () => {
    const { api } = await busyLoad();
    expect(api.calls.map((c) => [c.req.stepMs, c.req.priority])).toEqual([
      [60_000, 'high'],
      [STEP, 'auto'],
    ]);
    expect(api.calls.filter((c) => c.req.priority === 'low')).toHaveLength(0);
  });

  it('R2 flanks after 1 s quiet', async () => {
    const { api, t, store, v } = await busyLoad();
    store.setForeground(false);
    t.advance(CONTEXT_QUIET_MS - 1);
    await drain(12);
    expect(api.calls).toHaveLength(2);
    t.advance(1);
    await drain(12);
    const flanks = flankCalls(api.calls);
    expect(flanks.length).toBeGreaterThan(0);
    for (const c of flanks) {
      expect(c.req.toMs < v.grid.startMs || c.req.fromMs > v.grid.endMs).toBe(true);
    }
    expect(ladderCalls(api.calls)).toHaveLength(0);
  });

  it('R2 behind a whole answer of one request the visible part is read in the background, then the flanks', async () => {
    const { api, t, store } = setupB('gated', undefined, SIX_RUNS);
    answerAll(api);
    store.setForeground(true);
    const v = view(SIX);
    store.retain('o', v);
    store.setForeground(false);
    t.advance(CONTEXT_QUIET_MS);
    await drain(12);
    // Nothing is held, and nobody says that it shows.
    expect(api.calls).toHaveLength(0);
    store.setForeground(true);
    store.retain('o', { ...v, answered: true });
    await drain(12);
    expect(api.calls).toHaveLength(0);
    store.setForeground(false);
    t.advance(CONTEXT_QUIET_MS);
    await drain(12);
    expect(store.fresh(v)).toBe(true);
    expect(new Set(api.calls.map((c) => c.req.priority))).toEqual(new Set(['low']));
    expect(new Set(api.calls.map((c) => c.req.stepMs))).toEqual(new Set([STEP]));
    const isBeside = api.calls.map(
      (c) => c.req.toMs < v.grid.startMs || c.req.fromMs > v.grid.endMs,
    );
    expect(isBeside[0]).toBe(false);
    expect(isBeside.at(-1)).toBe(true);
    // Each part once.
    expect(new Set(api.calls.map((c) => c.req.fromMs)).size).toBe(api.calls.length);
  });

  it('R3 ladder after 5 s idle', async () => {
    const { api, t, store } = await busyLoad();
    store.setForeground(false);
    t.advance(CONTEXT_QUIET_MS);
    await drain(12);
    expect(flankCalls(api.calls).length).toBeGreaterThan(0);
    t.advance(LADDER_IDLE_MS - 1);
    await drain(12);
    expect(ladderCalls(api.calls)).toHaveLength(0);
    t.advance(1);
    await drain(12);
    const ladder = ladderCalls(api.calls);
    expect(ladder.some((c) => c.req.stepMs !== STEP && c.req.stepMs !== 60_000)).toBe(true);
  });

  it('R3 ladder at once when armed', async () => {
    const { api, t, store } = await busyLoad();
    store.setForeground(false);
    t.advance(CONTEXT_QUIET_MS);
    await drain(12);
    expect(flankCalls(api.calls).length).toBeGreaterThan(0);
    expect(ladderCalls(api.calls)).toHaveLength(0);
    store.armLadder();
    await drain(12);
    const ladder = ladderCalls(api.calls);
    expect(ladder.some((c) => c.req.stepMs !== STEP && c.req.stepMs !== 60_000)).toBe(true);
    expect(store.context()).toEqual({ open: true, ladder: true });
  });

  it('R4 busy resets the idle timer', async () => {
    const { api, t, store } = await busyLoad();
    const seen: string[] = [];
    store.onContext(() => {
      const c = store.context();
      seen.push(`${String(c.open)}/${String(c.ladder)}`);
    });
    store.setForeground(false);
    t.advance(CONTEXT_QUIET_MS);
    await drain(12);
    t.advance(3_000);
    await drain(12);
    store.setForeground(true);
    expect(store.context()).toEqual({ open: false, ladder: false });
    store.setForeground(false);
    t.advance(CONTEXT_QUIET_MS);
    await drain(12);
    t.advance(LADDER_IDLE_MS - 1);
    await drain(12);
    expect(ladderCalls(api.calls)).toHaveLength(0);
    t.advance(1);
    await drain(12);
    expect(ladderCalls(api.calls).length).toBeGreaterThan(0);
    expect(store.context()).toEqual({ open: true, ladder: true });
    expect(seen).toEqual(['true/false', 'false/false', 'true/false', 'true/true']);
  });

  it('R5 anchor tick keeps a context job', async () => {
    const { api, t, store } = setupB();
    // Window [kB, kB + 1 h] with the anchor 30 min past bucket k + 1's start: the visible bucket is
    // settled, the right flank (bucket k + 1, clamped at the anchor) is not.
    const k = 100;
    const A0 = (k + 1) * B + 1_800_000;
    const at = (dt: number) =>
      view({ fromMs: k * B, toMs: k * B + H, line: true, anchorMs: A0 + dt });
    const rightFlank = (c: RangeCall) =>
      c.req.stepMs === STEP && c.req.fromMs === bucketStartMs(k + 1, STEP);
    api.auto = (c) => (rightFlank(c) ? null : { series: [fn({ a: '1' }, () => 1)], scope: A1 });
    const v0 = at(0);
    store.retain('o', v0);
    const p = store.load('o', v0);
    await drain();
    t.advance(COARSE_DEBOUNCE);
    await p;
    await drain(12);
    const held = api.calls.filter(rightFlank);
    expect(held).toHaveLength(1);
    store.retain('o', at(30_000));
    await drain(12);
    expect(api.calls.filter(rightFlank)).toHaveLength(1);
    expect(held[0]?.signal?.aborted).toBe(false);
    store.retain('o', at(PREFETCH_MAX_AGE_MS + 1_000));
    await drain(12);
    expect(api.calls.filter(rightFlank)).toHaveLength(2);
    expect(held[0]?.signal?.aborted).toBe(true);
  });

  it('R6 releasing every owner disarms', async () => {
    const { api, t, store } = await busyLoad();
    store.setForeground(false);
    t.advance(CONTEXT_QUIET_MS);
    store.armLadder();
    await drain(12);
    expect(store.context().ladder).toBe(true);
    store.release('o');
    await drain();
    expect(store.context().ladder).toBe(false);
    // A new owner's cold view: flanks once the gate reopens, no ladder.
    const n = api.calls.length;
    store.setForeground(true);
    const v2 = view({ fromMs: 400 * B, toMs: 400 * B + 6 * H, line: true });
    store.retain('o2', v2);
    const p = store.load('o2', v2);
    await drain();
    t.advance(COARSE_DEBOUNCE);
    await p;
    store.setForeground(false);
    t.advance(CONTEXT_QUIET_MS);
    await drain(12);
    const sent = api.calls.slice(n);
    expect(flankCalls(sent).length).toBeGreaterThan(0);
    expect(ladderCalls(sent)).toHaveLength(0);
  });

  it('R7 a retain while open restarts the idle timer', async () => {
    const { api, t, store, v } = await busyLoad();
    store.setForeground(false);
    t.advance(CONTEXT_QUIET_MS);
    await drain(12);
    // Arm with the ladder's answers held back, then release: the ladder is never stored.
    api.auto = (c) =>
      c.req.priority === 'low' && c.req.stepMs !== STEP
        ? null
        : { series: [fn({ a: '1' }, () => 1)], scope: A1 };
    store.armLadder();
    await drain(12);
    expect(ladderCalls(api.calls).length).toBeGreaterThan(0);
    store.release('o');
    await drain();
    expect(store.context()).toEqual({ open: true, ladder: false });
    answerAll(api);
    // The same view again: held and fresh, so no load and no foreground change.
    const n = api.calls.length;
    expect(store.fresh(v)).toBe(true);
    store.retain('o', v);
    await drain(12);
    t.advance(LADDER_IDLE_MS - 1);
    await drain(12);
    expect(api.calls.slice(n)).toHaveLength(0);
    t.advance(1);
    await drain(12);
    expect(ladderCalls(api.calls.slice(n)).length).toBeGreaterThan(0);
    expect(store.context().ladder).toBe(true);
  });
  // A released visible pass (#562 review r1): answering → kept and reused; not answered → aborted.
  /** Another panel stays on screen (a release of the last owner is a page change). */
  const OTHER = { fromMs: 900 * B, toMs: 900 * B + H };
  async function fineInFlight(limits?: Limits) {
    const b = setupB('eager', limits, SIX_RUNS);
    const v = view(SIX);
    b.store.retain('other', view(OTHER));
    b.store.retain('o', v);
    const p = b.store.load('o', v).catch(() => null);
    await drain();
    b.api.calls[0]?.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    b.t.advance(COARSE_DEBOUNCE);
    await drain();
    const fineCall = b.api.calls.find((c) => c.req.stepMs === STEP);
    if (fineCall === undefined) throw new Error('no fine pass');
    return { ...b, v, p, fineCall };
  }

  it('a released visible pass that is answering finishes and is reused', async () => {
    const { api, store, v, fineCall } = await fineInFlight();
    fineCall.headers();
    store.release('o');
    await drain();
    expect(fineCall.signal?.aborted).toBe(false);
    fineCall.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    await drain();
    const n = api.calls.length;
    store.retain('o', v);
    const a = await store.load('o', v);
    await drain();
    expect(a.rank).toBe(1);
    expect(
      api.calls.slice(n).filter((c) => c.req.stepMs === STEP && c.req.priority !== 'low'),
    ).toHaveLength(0);
  });

  it('a returning panel waits on its kept pass instead of sending again', async () => {
    const { api, store, v, fineCall } = await fineInFlight();
    fineCall.headers();
    store.release('o');
    await drain();
    const n = api.calls.length;
    store.retain('o', v);
    const p = store.load('o', v);
    await drain();
    expect(api.calls.slice(n)).toHaveLength(0);
    fineCall.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    expect((await p).rank).toBe(1);
  });

  it('a released visible pass with no response yet is aborted', async () => {
    const { store, fineCall } = await fineInFlight();
    store.release('o');
    await drain();
    expect(fineCall.signal?.aborted).toBe(true);
  });

  it('a released load stops: its aborted pass is not sent again while the panel is away', async () => {
    const b = setupB('eager', undefined, SIX_RUNS);
    const v = view(SIX);
    b.store.retain('o', v);
    let outcome: unknown = null;
    const p = b.store.load('o', v).then(
      () => 'resolved',
      (e: unknown) => (e instanceof DOMException ? e.name : 'other'),
    );
    await drain();
    b.api.calls[0]?.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    b.t.advance(COARSE_DEBOUNCE);
    await drain();
    expect(b.api.calls.filter((c) => c.req.stepMs === STEP)).toHaveLength(1);
    b.store.release('o');
    // The release's microtask has run; its load is still outstanding: tracked until it settles.
    await Promise.resolve();
    expect(b.store.stats().released).toBe(1);
    // Another panel's retain runs `cancelUnwanted` again.
    b.store.retain('x', view({ fromMs: 700 * B, toMs: 700 * B + H }));
    outcome = await p;
    await drain(12);
    // It ends with the coarse fill it holds (rank 0), not a resend.
    expect(outcome).toBe('resolved');
    expect(b.api.calls.filter((c) => c.req.stepMs === STEP && c.req.fromMs < 200 * B)).toHaveLength(
      1,
    );
    expect(b.store.fresh(v)).toBe(false);
    // Its load settled: the owner id is not kept (no growth across unmounts).
    expect(b.store.stats().released).toBe(0);
    // Back in view: the fine pass is sent once more.
    b.store.retain('o', v);
    void b.store.load('o', v).catch(() => undefined);
    await drain(12);
    expect(b.api.calls.filter((c) => c.req.stepMs === STEP && c.req.fromMs < 200 * B)).toHaveLength(
      2,
    );
  });

  it('a kept pass is aborted when its owner returns with another view', async () => {
    const { store, fineCall } = await fineInFlight();
    fineCall.headers();
    store.release('o');
    await drain();
    expect(fineCall.signal?.aborted).toBe(false);
    store.retain('o', view({ fromMs: 500 * B, toMs: 500 * B + 6 * H, line: true }));
    expect(fineCall.signal?.aborted).toBe(true);
  });

  it('a kept pass is aborted when the page leaves (the last owner goes)', async () => {
    const { store, fineCall } = await fineInFlight();
    fineCall.headers();
    store.release('o');
    await drain();
    expect(fineCall.signal?.aborted).toBe(false);
    store.release('other');
    await drain();
    expect(fineCall.signal?.aborted).toBe(true);
  });

  it('a kept pass gives its slot to a waiting visible request', async () => {
    const { api, store, fineCall } = await fineInFlight({ inFlight: 1, lowInFlight: 1 });
    fineCall.headers();
    store.release('o');
    await drain();
    expect(fineCall.signal?.aborted).toBe(false);
    const n = api.calls.length;
    const w = view({ fromMs: 300 * B, toMs: 300 * B + H });
    store.retain('x', w);
    void store.load('x', w).catch(() => undefined);
    await drain();
    expect(fineCall.signal?.aborted).toBe(true);
    expect(api.calls.slice(n).map((c) => c.req.toMs)).toEqual([bucketLastMs(300, STEP)]);
  });

  it('a view change still cancels an answering visible pass (PRF-030)', async () => {
    const { store, fineCall } = await fineInFlight();
    fineCall.headers();
    store.retain('o', view({ fromMs: 500 * B, toMs: 500 * B + 6 * H, line: true }));
    expect(fineCall.signal?.aborted).toBe(true);
  });
});

describe('a minimum step and a data interval (ADR-0092)', () => {
  it('one length per step: 1 h with a minimum of 5m asks for 256 × 5 min and the pad, and no more', async () => {
    const api = scriptedRange();
    const store = createRangeStore({ api, scheduler: createScheduler(), now: () => 1_000_000 });
    store.observeScope('demo', { epoch: 'A', seq: 1 }, 1_000_000);
    const M5 = 300_000;
    const v = view({ ...W1, line: true, minMs: M5, scrapeMs: 60_000 });
    store.retain('o', v);
    const p = store.load('o', v);
    for (let i = 0; i < 20; i++) {
      await drain();
      for (const c of api.open()) c.respond({ series: [], scope: A1 });
    }
    await p;
    expect(api.calls.length).toBeGreaterThan(0);
    for (const { req } of api.calls) {
      expect(req.stepMs).toBeGreaterThanOrEqual(M5);
      expect(req.scrapeMs).toBe(60_000);
      if (req.stepMs === M5) expect(req.toMs - req.fromMs).toBe((256 - 1 + 4) * M5);
    }
  });

  it('two data intervals at one step are two entries and two families', async () => {
    const { api, store } = setup();
    const a = view({ ...W1 });
    const b = view({ ...W1, scrapeMs: 60_000 });
    expect(a.idKey).toBe('["demo","A","up","[]",true,null,15000]');
    expect(b.idKey).not.toBe(a.idKey);
    expect(familyKey(b.id)).not.toBe(familyKey(a.id));
    // Tagged: never the key of a filter.
    expect(view({ ...W1, filters: '60000' }).idKey).not.toBe(b.idKey);
    const pa = store.load('a', a);
    await drain();
    api.calls[0]?.respond({ series: [fn({ a: '1' }, () => 1)], scope: A1 });
    await pa;
    expect(store.peek(b)).toBeNull();
    expect(store.peekFilled(b)).toBeNull();
    expect(api.calls[0]?.req).not.toHaveProperty('scrapeMs');
    void store.load('b', b).catch(() => undefined);
    await drain();
    expect(api.calls).toHaveLength(2);
    expect(api.calls[1]?.req.scrapeMs).toBe(60_000);
    store.release('b');
  });
});
