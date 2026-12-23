/**
 * Requests of one length per step (#811, ADR-0087), part of `unit:range-store`: PulsusDB picks the
 * rollup level from a request's length, so every part of a chart must come from requests of one
 * length. `leveled` answers as PulsusDB does, with the documented switch points and three others.
 */
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/types';
import { planRangeView } from '../boards/rangeView';
import {
  DEFAULT_ROLLUPS,
  drain,
  fn,
  leveled,
  scriptedRange,
  type FnSeries,
  type RangeCall,
} from '../test/rangeApi';
import { BUCKET_STEPS, bucketLastMs, bucketOf, bucketStartMs } from './buckets';
import { createScheduler, fixedLimits, type Limits } from './rangeScheduler';
import {
  COARSE_DEBOUNCE_MS,
  LEASE_MS,
  REFUSED_MS,
  StoreBypass,
  createRangeStore,
  type RangeView,
} from './rangeStore';
import { requestTimeout } from './requestTimeout';
import { spanBytes } from './rangeStitch';

const S = 1_000;
const MIN = 60 * S;
const H = 60 * MIN;
const D = 24 * H;
/** The middle of a bucket at the 60 s step. */
const A0 = bucketStartMs(2_000, MIN) + 128 * MIN;

type Rollups = readonly (readonly [number, number])[];
const ROLLUPS: readonly (readonly [string, Rollups])[] = [
  ['the documented defaults', DEFAULT_ROLLUPS],
  [
    'the measured installation',
    [
      [28_800, 60],
      [97_200, 720],
      [604_800, 7_200],
    ],
  ],
  [
    '5 min blocks',
    [
      [7_000, 60],
      [50_000, 300],
      [200_000, 3_600],
    ],
  ],
  [
    'an earlier second switch',
    [
      [10_800, 60],
      [57_600, 720],
      [604_800, 7_200],
    ],
  ],
];

interface ViewOpts {
  readonly fromMs: number;
  readonly toMs: number;
  readonly anchorMs?: number;
  readonly widthPx?: number;
  readonly line?: boolean;
  readonly epoch?: number;
  readonly text?: string;
}

function view(o: ViewOpts): RangeView {
  const v = planRangeView({
    tenant: 'demo',
    scope: 'A',
    text: o.text ?? 'up',
    vars: '[]',
    rate: true,
    line: o.line ?? true,
    window: { fromMs: o.fromMs, toMs: o.toMs },
    widthPx: o.widthPx ?? 632,
    epoch: o.epoch ?? 0,
    anchorMs: o.anchorMs ?? A0,
  });
  if (v === null) throw new Error('no view');
  return v;
}

/** A window of `span` that ends at `anchorMs` (a board's `now-…`). */
const live = (span: number, anchorMs: number, o: Partial<ViewOpts> = {}): RangeView =>
  view({ fromMs: anchorMs - span, toMs: anchorMs, anchorMs, ...o });

function timers() {
  let now = 0;
  let id = 0;
  const q: { at: number; f: () => void; id: number }[] = [];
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

function setup(limits?: Limits) {
  const api = scriptedRange();
  const t = timers();
  const clock = { t: 1_000_000 };
  const store = createRangeStore({
    api,
    scheduler: createScheduler(limits === undefined ? undefined : fixedLimits(limits)),
    now: () => clock.t,
    timers: t,
    random: () => 0,
  });
  store.observeScope('demo', { epoch: 'A', seq: 1 }, 1_000_000);
  /** Shows `v` as a panel does, and waits for its load, its flanks and its ladder. */
  const show = async (v: RangeView, owner = 'o') => {
    store.retain(owner, v);
    const p = store.load(owner, v);
    p.catch(() => undefined);
    await drain();
    t.advance(COARSE_DEBOUNCE_MS);
    const a = await p;
    await drain(8);
    return a;
  };
  return { api, t, clock, store, show };
}

const lengthMs = (c: RangeCall): number => c.req.toMs - c.req.fromMs;
const at = (calls: readonly RangeCall[], stepMs: number): RangeCall[] =>
  calls.filter((c) => c.req.stepMs === stepMs);
const distinct = (vs: Iterable<number>): number[] => [...new Set(vs)];
const only = (value: number): FnSeries[] => [fn({ a: '1' }, () => value)];
const busy = () => new ApiError('busy', 'too many queries');

describe('one level per step (#811)', () => {
  for (const [name, rollups] of ROLLUPS) {
    it(`one level: cold, refresh, pan, zoom (${name})`, async () => {
      for (const span of [6 * H, D, 7 * D]) {
        const { api, show } = setup();
        api.auto = leveled(rollups);
        const back = (by: number, w: number = span) => {
          const to = A0 + 5 * H - by;
          return view({ fromMs: to - w, toMs: to, anchorMs: A0 + 5 * H });
        };
        for (const v of [
          live(span, A0),
          live(span, A0 + 30 * S),
          live(span, A0 + 5 * H),
          back(span / 2),
          back(3.5 * span),
          back(3.5 * span + span / 3, span / 3),
        ]) {
          const a = await show(v);
          expect(a.rank).toBe(1);
          expect(distinct(a.visible.series[0]?.values ?? [])).toHaveLength(1);
        }
        for (const step of new Set(api.calls.map((c) => c.req.stepMs ?? 0))) {
          expect(distinct(at(api.calls, step).map(lengthMs)), String(step)).toHaveLength(1);
        }
      }
    });

    it(`a point doesn't depend on its request (${name})`, async () => {
      for (const [span, widthPx, stepMs] of [
        [D, 632, MIN],
        [2 * D, 632, 2 * MIN],
        [20 * D, 480, 30 * MIN],
      ] as const) {
        const { api, show } = setup();
        api.auto = leveled(rollups, true);
        const v = live(span, A0, { widthPx });
        expect(v.id.stepMs).toBe(stepMs);
        const panned = view({ fromMs: A0 - 2 * span, toMs: A0 - span, widthPx });
        for (const a of [await show(v), await show(panned)]) {
          expect(distinct(a.visible.series[0]?.values ?? []), String(stepMs)).not.toContain(-1);
        }
      }
    });
  }

  it('a refresh replaces only the tail', async () => {
    const { api, store, show } = setup();
    api.auto = (c) => ({ series: only(api.calls.indexOf(c)) });
    const v = live(D, A0);
    const before = await show(v);
    const cold = before.visible.series[0]?.values ?? new Float64Array(0);
    const bytes = store.stats().bytes;
    const tailMs = bucketStartMs(bucketOf(A0, MIN), MIN);
    let grown = spanBytes(1, BUCKET_STEPS);
    for (const dt of [30 * S, 60 * S]) {
      const n = api.calls.length;
      const held = store.stats().bytes;
      const a = await show(live(D, A0 + dt));
      const sent = api.calls.slice(n);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.req.fromMs).toBe(tailMs - 3 * BUCKET_STEPS * MIN);
      expect(sent[0]?.req.toMs).toBe(tailMs + (BUCKET_STEPS - 1 + 12) * MIN);
      const s = a.visible.series[0];
      s?.timestamps.forEach((t, i) => {
        const was = cold[Math.round((t - before.visible.startMs) / MIN)];
        expect(s.values[i]).toBe(t >= tailMs ? n : was);
      });
      expect(store.stats().bytes - held).toBeLessThanOrEqual(grown);
      grown = 0;
    }
    expect(store.stats().bytes - bytes).toBeLessThanOrEqual(spanBytes(1, BUCKET_STEPS));
  });

  it('a flank over the screen changes nothing', async () => {
    const { api, store, show } = setup();
    api.auto = (c) => (c.req.priority === 'low' ? null : { series: only(api.calls.indexOf(c)) });
    const v = live(D, A0, { anchorMs: A0 + 10 * D });
    const a = await show(v);
    const vsig = store.peek(v)?.vsig;
    expect(vsig).toBeDefined();
    expect(at(api.open(), MIN).length).toBeGreaterThan(0);
    api.auto = (c) => ({ series: only(api.calls.indexOf(c)) });
    await drain(8);
    expect(api.open()).toEqual([]);
    const b = store.peek(v);
    expect(b?.vsig).toBe(vsig);
    expect(b?.visible.series[0]?.values).toEqual(a.visible.series[0]?.values);
  });

  it('a refused layer of the 3D view does not stop the flanks (#819)', async () => {
    const { api, store, show } = setup();
    api.auto = leveled(DEFAULT_ROLLUPS);
    const v = live(D, A0);
    await show(v);
    const week = view({ fromMs: A0 - 8 * D, toMs: A0 - 7 * D });
    const layer: RangeView = { ...week, flanks: [], line: false, layer: () => true };
    const load = async (): Promise<unknown> => {
      store.retain('l', layer);
      const p = store.load('l', layer).catch((e: unknown) => e);
      await drain();
      for (const c of api.open()) c.reject(new ApiError('tooBroad', 'too many samples'));
      const e = await p;
      store.release('l');
      await drain();
      return e;
    };
    api.auto = null;
    const first = await load();
    expect(first).toBeInstanceOf(ApiError);
    // Asked for again, it fails with the same reason and no request.
    const n = api.calls.length;
    expect(await load()).toEqual(first);
    expect(api.calls).toHaveLength(n);
    // The chart goes on: a view far back gets its flanks.
    api.auto = leveled(DEFAULT_ROLLUPS);
    await show(view({ fromMs: A0 - 31 * D, toMs: A0 - 30 * D }));
    expect(at(api.calls.slice(n), MIN).some((c) => c.req.priority === 'low')).toBe(true);
  });

  it('settles after the pad', async () => {
    for (const [stepMs, widthPx, agoMin, again] of [
      [5 * MIN, 144, 19, true],
      [5 * MIN, 144, 21, false],
      [MIN, 632, 11, true],
      [MIN, 632, 13, false],
    ] as const) {
      const { api, show } = setup();
      api.auto = (c) => ({ series: only(api.calls.indexOf(c)) });
      const k = 500;
      const anchorMs = bucketLastMs(k, stepMs) + agoMin * MIN;
      const v = live(D, anchorMs, { widthPx, line: false });
      expect(v.id.stepMs).toBe(stepMs);
      const valueOf = async (x: RangeView) => {
        const r = (await show(x)).visible;
        return r.series[0]?.values[(bucketLastMs(k, stepMs) - r.startMs) / stepMs];
      };
      const first = await valueOf(v);
      const second = await valueOf(live(D, anchorMs + 30 * S, { widthPx, line: false }));
      expect(second !== first, `${String(stepMs)} ms, ${String(agoMin)} min`).toBe(again);
    }
  });
});

describe('the cold load (#811, PRF-027)', () => {
  it('coarse pass only when it is cheaper', async () => {
    const sent = async (v: RangeView) => {
      const { api, t, store } = setup();
      store.retain('o', v);
      void store.load('o', v).catch(() => undefined);
      await drain();
      t.advance(COARSE_DEBOUNCE_MS - 1);
      await drain();
      const first = api.calls.map((c) => [c.req.stepMs, c.req.priority]);
      const newest = api.calls[0];
      t.advance(1);
      await drain();
      return { first, all: api.calls.map((c) => [c.req.stepMs, c.req.priority]), newest };
    };
    const six = await sent(live(6 * H, A0));
    expect(six.first).toEqual([[MIN, 'high']]);
    expect(six.all.slice(1).map(([s]) => s)).toEqual([15 * S, 15 * S]);

    const day = await sent(live(D, A0));
    expect(day.first).toEqual([[MIN, 'high']]);
    expect(day.all).toEqual([
      [MIN, 'high'],
      [MIN, 'auto'],
    ]);
    expect(day.newest?.req.toMs).toBeGreaterThan(A0);

    const week = await sent(live(7 * D, A0, { widthPx: 752 }));
    expect(new Set(week.first.map(([s]) => s))).toEqual(new Set([30 * MIN]));
    expect(week.all.length).toBeGreaterThan(week.first.length);
    for (const [s] of week.all.slice(week.first.length)) expect(s).toBe(5 * MIN);
  });

  it('a refused newest window does not end the wait for the others', async () => {
    const { api, t, store } = setup();
    const v = live(D, A0);
    store.retain('o', v);
    const p = store.load('o', v);
    await drain();
    api.calls[0]?.reject(busy());
    await drain();
    t.advance(COARSE_DEBOUNCE_MS);
    await drain();
    expect(at(api.calls, MIN)).toHaveLength(2);
    t.advance(500);
    await drain();
    expect(at(api.calls, MIN)).toHaveLength(3);
    api.auto = () => ({ series: only(1) });
    expect((await p).rank).toBe(1);
  });

  it("every panel's newest window first", async () => {
    const { api, t, store } = setup({ inFlight: 3, lowInFlight: 1 });
    const texts = ['a', 'b', 'c', 'd'];
    for (const text of texts) {
      const v = live(D, A0, { text });
      store.retain(text, v);
      void store.load(text, v).catch(() => undefined);
    }
    await drain();
    t.advance(COARSE_DEBOUNCE_MS);
    await drain();
    const names = () =>
      api.calls.map((c) => `${c.req.query}${c.req.toMs > A0 ? ' newest' : ' second'}`);
    expect(names()).toEqual(['a newest', 'b newest', 'c newest']);
    for (const c of [api.calls[0], api.calls[1]]) {
      c?.respond({ series: only(1) });
      await drain();
    }
    expect(names().slice(3)).toEqual(['a second', 'd newest']);
    expect(at(api.calls, MIN)).toHaveLength(5);
  });

  it('a tick beside a cold load', async () => {
    const { api, t, store } = setup();
    const load = (v: RangeView) => {
      store.retain('o', v);
      const p = store.load('o', v);
      p.catch(() => undefined);
      return p;
    };
    void load(live(D, A0));
    await drain();
    t.advance(COARSE_DEBOUNCE_MS);
    await drain();
    const cold = [...api.calls];
    expect(at(cold, MIN)).toHaveLength(2);
    void load(live(D, A0 + 30 * S));
    await drain();
    expect(api.calls).toHaveLength(3);
    expect(api.open()).toHaveLength(3);
    const last = load(live(D, A0 + 60 * S));
    await drain();
    expect(api.calls).toHaveLength(4);
    expect(api.calls[2]?.signal?.aborted).toBe(true);
    expect(api.open()).toEqual([...cold, api.calls[3]]);
    for (const c of api.open()) c.respond({ series: only(api.calls.indexOf(c)) });
    const vs = (await last).visible.series[0]?.values;
    expect(vs?.at(-1)).toBe(3);
    expect(vs?.[0]).toBe(1);
  });
});

describe('background requests of one length (#811)', () => {
  const STEP = 15 * S;
  const B = BUCKET_STEPS * STEP;
  const hour = (k: number) => view({ fromMs: k * B, toMs: k * B + H, anchorMs: 900 * B });

  it('a flank a view waits for is retried', async () => {
    for (const pan of [true, false]) {
      const { api, t, store, show } = setup();
      // Every request but the flank of bucket 96, which is left open.
      const flank = (c: RangeCall) =>
        c.req.stepMs === STEP && c.req.fromMs === bucketStartMs(93, STEP);
      api.auto = (c) => (flank(c) ? null : { series: only(1) });
      await show(hour(100));
      await show(hour(97));
      const sent = api.calls.filter(flank);
      expect(sent).toHaveLength(1);
      const next = hour(94);
      let p: Promise<unknown> = Promise.resolve();
      if (pan) {
        store.retain('o', next);
        p = store.load('o', next);
        p.catch(() => undefined);
        await drain();
        expect(api.calls.filter(flank)).toHaveLength(1);
      }
      sent[0]?.reject(busy());
      await drain();
      api.auto = () => ({ series: only(2) });
      t.advance(500);
      await drain(8);
      expect(api.calls.filter(flank)).toHaveLength(pan ? 2 : 1);
      if (!pan) continue;
      await p;
      expect(store.peek(next)?.rank).toBe(1);
    }
  });

  it('a long ladder level is skipped', async () => {
    const { api, show } = setup();
    api.auto = () => ({ series: only(1) });
    await show(live(D, A0));
    expect(at(api.calls, 2 * MIN)).toEqual([]);
    const ten = at(api.calls, 10 * MIN);
    expect(ten.length).toBeGreaterThan(0);
    expect(ten.length).toBeLessThanOrEqual(3);
  });

  it('too many series', async () => {
    const many = (n: number): FnSeries[] =>
      Array.from({ length: n }, (_, i) => fn({ i: String(i) }, () => 1));
    const day = setup();
    day.api.auto = () => ({ series: many(1_500) });
    const v = live(D, A0, { line: false });
    await expect(day.show(v)).rejects.toBeInstanceOf(StoreBypass);
    expect(day.store.bypassed(v)).toBe(true);

    // Four buckets of 3 000 series are over the limit; the one on screen isn't.
    const one = setup();
    one.api.auto = () => ({ series: many(3_000) });
    const w = view({ fromMs: 100 * B, toMs: 100 * B + H, anchorMs: 900 * B, line: false });
    const a = await one.show(w);
    expect(a.rank).toBe(1);
    expect(one.api.calls[0]?.req.fromMs).toBe(bucketStartMs(97, STEP));
    expect(one.store.stats().bytes).toBe(spanBytes(3_000, BUCKET_STEPS));
  });
});

// PulsusDB's limits (samples read, memory, time) grow with a request's length, and a request is
// longer than a short window needs: a query it can answer for the window may be refused at it.
describe('a request too heavy for its length (#811)', () => {
  const STEP = 15 * S;
  const tooBroad = () => new ApiError('tooBroad', 'too many samples');
  const hourly = (o: Partial<ViewOpts> = {}) => live(H, A0, { line: false, ...o });

  it('falls back to a single request of the window, for a while and at short windows only', async () => {
    for (const refusal of [tooBroad(), new ApiError('timeout', 'timed out at PulsusDB')]) {
      const { api, clock, store } = setup();
      const v = hourly();
      expect(v.id.stepMs).toBe(STEP);
      store.retain('o', v);
      const p = store.load('o', v);
      await drain();
      expect(lengthMs(api.calls[0] as RangeCall)).toBeGreaterThan(H);
      api.calls[0]?.reject(refusal);
      await expect(p).rejects.toBeInstanceOf(StoreBypass);
      expect(store.bypassed(v)).toBe(true);
      // Narrower, or a tick later: the same length would be refused again, so nothing is sent.
      const narrow = live(5 * MIN, A0, { line: false });
      expect(store.bypassed(narrow)).toBe(true);
      expect(store.bypassed(live(H, A0 + 30 * S, { line: false }))).toBe(true);
      const n = api.calls.length;
      await expect(store.load('o', narrow)).rejects.toBeInstanceOf(StoreBypass);
      expect(api.calls).toHaveLength(n);
      // A window as long as the request takes the store at once, and any after a while.
      const wide = live(6 * H, A0, { line: false });
      expect(wide.idKey).toBe(v.idKey);
      expect(store.bypassed(wide)).toBe(false);
      let told = 0;
      store.subscribe(v.idKey, () => {
        told++;
      });
      clock.t += REFUSED_MS - 1;
      store.tick();
      expect(store.bypassed(v)).toBe(true);
      clock.t += 1;
      store.tick();
      expect(store.bypassed(v)).toBe(false);
      expect(told).toBe(1);
    }
  });

  it('every short view of the query falls back, also one that waits for its own request', async () => {
    // Two times on one page: both views are released when the refusal bypasses them, as the hooks do.
    for (const [span, line] of [
      [H, false],
      [6 * H, true],
    ] as const) {
      const { api, t, store } = setup();
      const a = live(H, A0, { line: false });
      const b = view({ fromMs: A0 - 9 * D, toMs: A0 - 9 * D + span, line });
      expect(b.idKey).toBe(a.idKey);
      const kinds: string[] = [];
      const loads = [a, b].map((v, i) => {
        const o = String(i);
        store.retain(o, v);
        store.subscribe(v.idKey, () => {
          if (store.bypassed(v)) store.release(o);
        });
        return store.load(o, v).then(
          () => kinds.push('data'),
          (e: unknown) => kinds.push(e instanceof Error ? e.name : 'other'),
        );
      });
      await drain();
      const first = api.calls.find((c) => c.req.toMs > A0);
      first?.reject(tooBroad());
      await drain();
      if (line) {
        // As long as the request: it isn't bypassed, and goes on.
        api.auto = () => ({ series: only(1) });
        t.advance(COARSE_DEBOUNCE_MS);
      }
      await Promise.all(loads);
      expect(kinds).toEqual(['StoreBypass', line ? 'data' : 'StoreBypass']);
    }
  });

  it('a view cancelled while it waits behind its first pass falls back too', async () => {
    const { api, store } = setup();
    // 3 h at 480 px: a step of 15 s behind a coarse pass; shorter than a request.
    const b = view({ fromMs: A0 - 9 * D, toMs: A0 - 9 * D + 3 * H, widthPx: 480 });
    const a = live(H, A0, { line: false });
    expect(b.idKey).toBe(a.idKey);
    store.retain('a', a);
    store.retain('b', b);
    store.subscribe(b.idKey, () => {
      if (store.bypassed(b)) store.release('b');
    });
    const pa = store.load('a', a);
    pa.catch(() => undefined);
    const pb = store.load('b', b);
    pb.catch(() => undefined);
    await drain();
    expect(at(api.calls, STEP)).toHaveLength(1);
    expect(api.calls).toHaveLength(2);
    at(api.calls, STEP)[0]?.reject(tooBroad());
    await expect(pa).rejects.toBeInstanceOf(StoreBypass);
    await expect(pb).rejects.toBeInstanceOf(StoreBypass);
  });

  it('a refused background or coarse request is not sent again for a while', async () => {
    // The ladder of 1 h (30 s step), over three ticks.
    const { api, clock, show } = setup();
    const refusing = async (v: RangeView) => {
      const p = show(v);
      await drain();
      for (const c of at(api.open(), 30 * S)) c.reject(tooBroad());
      await p;
      for (const c of at(api.open(), 30 * S)) c.reject(tooBroad());
      await drain();
    };
    api.auto = (c) => (c.req.stepMs === 30 * S ? null : { series: only(1) });
    await refusing(live(H, A0));
    const sent = at(api.calls, 30 * S).length;
    expect(sent).toBeGreaterThan(0);
    for (const dt of [30, 60, 90]) await refusing(live(H, A0 + dt * S));
    expect(at(api.calls, 30 * S)).toHaveLength(sent);
    clock.t += REFUSED_MS;
    await refusing(live(H, A0 + 120 * S));
    expect(at(api.calls, 30 * S).length).toBeGreaterThan(sent);

    // The coarse pass of 6 h: the next cold view goes without it.
    const cold = setup();
    cold.api.auto = (c) => (c.req.stepMs === STEP ? { series: only(1) } : null);
    for (const back of [0, 100 * D]) {
      const v = view({ fromMs: A0 - back - 6 * H, toMs: A0 - back });
      cold.store.retain('o', v);
      const p = cold.store.load('o', v);
      await drain();
      const coarse = at(cold.api.open(), MIN).filter((c) => c.req.priority === 'high');
      expect(coarse).toHaveLength(back === 0 ? 1 : 0);
      for (const c of coarse) c.reject(tooBroad());
      await drain();
      cold.t.advance(COARSE_DEBOUNCE_MS);
      expect((await p).rank).toBe(1);
    }
  });

  it('is the error when the window is as long, or when the connection stalled', async () => {
    const { api, store } = setup();
    const v = live(6 * H, A0, { line: false });
    const p = store.load('o', v);
    await drain();
    for (const c of api.open()) c.reject(tooBroad());
    await expect(p).rejects.toMatchObject({ kind: 'tooBroad' });
    expect(store.bypassed(v)).toBe(false);

    const stalled = setup();
    requestTimeout.ms = 20;
    try {
      const w = hourly();
      await expect(stalled.store.load('o', w)).rejects.toMatchObject({ kind: 'timeout' });
      expect(stalled.store.bypassed(w)).toBe(false);
    } finally {
      requestTimeout.ms = 60_000;
    }
  });

  it('a coarse pass refused for its length does not fail the load', async () => {
    const { api, t, store } = setup();
    const v = live(6 * H, A0);
    store.retain('o', v);
    const p = store.load('o', v);
    p.catch(() => undefined);
    await drain();
    expect(api.calls.map((c) => c.req.stepMs)).toEqual([MIN]);
    api.calls[0]?.reject(tooBroad());
    await drain();
    api.auto = (c) => (c.req.stepMs === STEP ? { series: only(1) } : null);
    t.advance(COARSE_DEBOUNCE_MS);
    expect((await p).rank).toBe(1);
  });
});

describe('what a load waits for and keeps (#811)', () => {
  /** 30 min into a bucket at the 15 s step: an hour ends in it and begins in a settled one. */
  const N0 = bucketStartMs(500_000, 15 * S) + 30 * MIN;
  const hour = (dt: number) => live(H, N0 + dt, { line: false });

  it('a flank with more series does not bypass the view', async () => {
    const { api, store, show } = setup();
    const many = (n: number): FnSeries[] =>
      Array.from({ length: n }, (_, i) => fn({ i: String(i) }, () => 1));
    const v = live(D, A0);
    const visibleFrom = bucketStartMs(v.visible.k0, MIN);
    api.auto = (c) => {
      if (c.req.stepMs !== MIN) return null;
      const last = c.req.toMs - 12 * MIN;
      return { series: many(last < visibleFrom ? 1_500 : 500) };
    };
    await show(v);
    const n = api.calls.length;
    const a = await show(live(D, A0 + 30 * S));
    expect(api.calls.length).toBeGreaterThan(n);
    expect(a.rank).toBe(1);
    expect(store.bypassed(v)).toBe(false);
  });

  it('ends once its data is complete, whatever an older request does', async () => {
    for (const older of ['fails', 'stalls'] as const) {
      const { api, store } = setup();
      store.retain('o', hour(0));
      store.load('o', hour(0)).catch(() => undefined);
      await drain();
      store.retain('o', hour(30 * S));
      const p = store.load('o', hour(30 * S));
      p.catch(() => undefined);
      await drain();
      expect(api.open()).toHaveLength(2);
      api.calls[1]?.respond({ series: only(2) });
      await drain();
      if (older === 'fails') api.calls[0]?.reject(new ApiError('unavailable', 'down'));
      const a = await Promise.race([p, drain(20).then(() => null)]);
      expect(a?.visible.series[0]?.values.at(-1), older).toBe(2);
    }
  });

  it('a load past the lease replaces the unfinished tail', async () => {
    const { api, clock, store } = setup();
    const v = hour(0);
    store.retain('o', v);
    api.auto = () => ({ series: only(1) });
    await store.load('o', v);
    clock.t += LEASE_MS + 1;
    api.auto = () => ({ series: only(2) });
    const vs = (await store.load('o', v)).visible.series[0]?.values;
    expect(vs?.at(-1)).toBe(2);
    // The settled bucket keeps its data.
    expect(vs?.[0]).toBe(1);
  });

  it('a request that brings nothing a view wants is cancelled', async () => {
    // An hour inside one unsettled bucket: the older buckets of the request are nobody's.
    const inside = bucketStartMs(500_000, 15 * S) + 62 * MIN;
    const tick = setup();
    for (const dt of [0, 30 * S]) {
      const v = live(H, inside + dt, { line: false });
      expect(v.visible.k1 - v.visible.k0).toBe(1);
      tick.store.retain('o', v);
      tick.store.load('o', v).catch(() => undefined);
      await drain();
    }
    expect(tick.api.calls.map((c) => c.signal?.aborted)).toEqual([true, false]);

    // Back on held data: the request for what lay past it goes, though its run overlaps.
    const B = BUCKET_STEPS * 15 * S;
    const at = (k: number) =>
      view({ fromMs: k * B, toMs: k * B + H, anchorMs: 900 * B, line: false });
    const pan = setup();
    pan.api.auto = () => ({ series: only(1) });
    pan.store.retain('o', at(100));
    await pan.store.load('o', at(100));
    pan.api.auto = null;
    pan.store.retain('o', at(102));
    pan.store.load('o', at(102)).catch(() => undefined);
    await drain();
    expect(pan.api.open()).toHaveLength(1);
    pan.store.retain('o', at(100));
    expect(pan.api.open()).toHaveLength(0);
  });

  it('after Refresh now only the newest window is interactive', async () => {
    const { api, show } = setup();
    api.auto = () => ({ series: only(1) });
    await show(live(D, A0));
    const n = api.calls.length;
    await show(live(D, A0, { epoch: 1 }));
    const sent = at(api.calls.slice(n), MIN).filter((c) => c.req.priority !== 'low');
    expect(sent.map((c) => c.req.priority)).toEqual(['high', 'auto']);
    expect(sent[0]?.req.toMs).toBeGreaterThan(A0);
  });
});
