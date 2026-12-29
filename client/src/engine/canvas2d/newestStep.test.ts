// #857: from the step asked for to the drawn chart: a heatmap's column and a state timeline's run stand over
// the time they are about, and the newest one is seen at every range and width.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { asOf, type ExploreResult } from '../../vis/autovis';
import type { FrameData, HoverEvent, SelectEvent, TimeWindow, VisSpec } from '../api';
import { harness, key, pointer, wheel, type Harness } from '../../test/engineHarness';
import { randomInts } from '../../test/randomInts';
import { last } from '../../test/cameraKit';
import { chartGrid } from '../../data/step';
import { framePlan } from '../../vis/framePlan';
import { panelUnits } from '../../vis/units';
import { colour, sequentialRamp } from '../../styles/tokens';
import { FOLLOW_HOLD_MS, FOLLOW_MS } from '../controller/morph';
import { Canvas2DEngine } from './Canvas2DEngine';

const M = 60_000;
const H = 60 * M;
/** Now: no multiple of any step. */
const TO = Date.UTC(2026, 0, 5, 12, 7, 13);
const EMPTY = { truncated: false, warnings: [], infos: [], queryId: null, dataAgeMs: null, readCache: null, readCacheThroughMs: null }; // prettier-ignore

/** Minutes and width: a step from 0.3 px to 22 px. */
const CASES = [
  [5, 500],
  [15, 500],
  [60, 1200],
  [24 * 60, 300],
  [24 * 60, 500],
  [7 * 24 * 60, 500],
  [30 * 24 * 60, 300],
  [30 * 24 * 60, 1200],
] as const;

interface Labelled {
  readonly labels: Readonly<Record<string, string>>;
  readonly at: (tMs: number, stepMs: number) => number;
}

interface Opts {
  perStep?: boolean;
  spec?: Partial<VisSpec>;
  keys?: HTMLElement;
  /** A fixed window, not one up to now. */
  past?: boolean;
  isolated?: string;
  /** The frame's clock moves with `advance` (a refresh's glide). */
  clock?: boolean;
}

/** The answer over `w`, planned. */
function answer(
  vis: 'heatmap' | 'stateTimeline',
  w: TimeWindow,
  width: number,
  series: readonly Labelled[],
  o: Opts = {},
) {
  const g = chartGrid(w.fromMs, w.toMs, width, false);
  if (g === null) throw new Error('no grid');
  const n = Math.round((g.endMs - g.startMs) / g.stepMs) + 1;
  const ts = Float64Array.from({ length: n }, (_, i) => g.startMs + i * g.stepMs);
  const raw = {
    kind: 'series',
    source: 'range',
    stepMs: g.stepMs,
    completeness: EMPTY,
    series: series.map((s, i) => ({
      key: `000000000000000${String(i + 1)}`,
      labels: s.labels,
      timestamps: ts,
      values: ts.map((t) => s.at(t, g.stepMs)),
    })),
  } as unknown as ExploreResult;
  const r = asOf(raw, w.toMs, o.past !== true);
  const plan = framePlan(vis, r, {
    isolatedKey: o.isolated ?? null,
    title: 'T',
    units: panelUnits(undefined, vis, false),
    ...(o.perStep === undefined ? {} : { perStep: o.perStep }),
  });
  if (plan.spec === null || plan.data === null) throw new Error('no plan');
  return { spec: { ...plan.spec, ...o.spec } as VisSpec, data: plan.data, stepMs: g.stepMs };
}

function chart(
  vis: 'heatmap' | 'stateTimeline',
  minutes: number,
  width: number,
  series: readonly Labelled[],
  o: Opts = {},
) {
  const w = { fromMs: TO - minutes * M, toMs: TO };
  const plan = answer(vis, w, width, series, o);
  const h = harness(Canvas2DEngine, {
    ...(o.keys === undefined ? {} : { keyTarget: o.keys }),
    ...(o.clock === true ? { clockNow: true } : {}),
  });
  const sel: SelectEvent[] = [];
  h.frame.on('select', (e) => sel.push(e));
  h.frame.setSpec(plan.spec);
  h.frame.setData(plan.data satisfies FrameData);
  h.frame.setTimeWindow(w);
  h.frame.resize(width, 200, 1);
  h.flush();
  return { h, sel, s: last(h), stepMs: plan.stepMs, w };
}
function hoverAt(h: Harness, x: number, y: number): HoverEvent {
  pointer(h.canvas, 'pointermove', x, y);
  h.flush();
  const e = h.hover.at(-1);
  if (e === null || e === undefined) throw new Error('no hover');
  return e;
}
function clickAt(h: Harness, x: number, y: number): void {
  pointer(h.canvas, 'pointerdown', x, y);
  pointer(h.canvas, 'pointerup', x, y);
  h.flush();
}

/** Requests of ≤ 1 s and of more, one a minute, with a burst of 900 at `burst`. */
const buckets = (burst: number): Labelled[] => {
  const count = (t: number, step: number) => step / M + (burst > t - step && burst <= t ? 900 : 0);
  return [
    { labels: { __name__: 'd_bucket', le: '1' }, at: count },
    { labels: { __name__: 'd_bucket', le: '+Inf' }, at: (t, s) => count(t, s) + 1 },
  ];
};

describe('unit:heatmap-step-end (#857)', () => {
  it.each(CASES)(
    'over %i min on %i px a burst just before now is seen, over its own time',
    (minutes, width) => {
      const burst = TO - 1_000;
      const { h, s, sel, w } = chart('heatmap', minutes, width, buckets(burst));
      const top = h
        .layer()
        .ops.filter((o) => o.op === 'fillRect' && o.fillStyle === sequentialRamp.dark.at(-1));
      expect(top.length).toBeGreaterThan(0);
      const x = s.plot.x + s.plot.width - 0.5;
      const y = s.plot.y + s.plot.height - 20;
      const e = hoverAt(h, x, y);
      if (!('rows' in e) || e.tMs === null || !('toMs' in e)) throw new Error('no column');
      expect(e.rows[0]?.value).toBeGreaterThan(900);
      expect(e.tMs).toBeLessThan(burst);
      expect(e.toMs).toBeGreaterThanOrEqual(burst);
      expect(e.xCss).toBeLessThanOrEqual(s.plot.x + s.plot.width);
      clickAt(h, x, y);
      const item = sel.at(-1)?.item;
      if (item?.kind !== 'bucket') throw new Error('no bucket');
      expect(item.count).toBeGreaterThan(900);
      expect([item.tMs, item.toMs]).toEqual([e.tMs, e.toMs]);
      expect(w.toMs).toBeLessThanOrEqual(item.toMs);
    },
  );

  it.each(CASES)(
    'over %i min on %i px a click on a burst in the middle has its time',
    (minutes, width) => {
      for (const share of [0.31, 0.5, 0.777]) {
        const burst = TO - Math.round(share * minutes * M);
        const { h, s, sel } = chart('heatmap', minutes, width, buckets(burst));
        const cell = h.layer().ops.find((o) => o.op === 'fillRect' && o.fillStyle === sequentialRamp.dark.at(-1)); // prettier-ignore
        const [x = 0, y = 0, cw = 0, ch = 0] = (cell?.args ?? []).map(Number);
        expect(cw).toBeGreaterThan(0);
        clickAt(h, x + cw / 2, y + ch / 2);
        const item = sel.at(-1)?.item;
        if (item?.kind !== 'bucket') throw new Error('no bucket');
        expect(item.count).toBeGreaterThan(900);
        expect(item.tMs).toBeLessThan(burst);
        expect(item.toMs).toBeGreaterThanOrEqual(burst);
        expect(s.max).toBeLessThan(1_000 + minutes);
      }
    },
  );

  it('several steps in one pixel are drawn as the highest, and a gap beside it does not hide it', () => {
    const burst = TO - 10 * 24 * H;
    const { h, s } = chart('heatmap', 30 * 24 * 60, 300, [
      {
        labels: { __name__: 'd_bucket', le: '1' },
        at: (t, step) => (burst > t - step && burst <= t ? 900 : t < burst ? NaN : 1),
      },
      {
        labels: { __name__: 'd_bucket', le: '+Inf' },
        at: (t, step) => (burst > t - step && burst <= t ? 901 : t < burst ? NaN : 2),
      },
    ]);
    const x = s.plot.x + ((burst - s.fromMs) / (s.toMs - s.fromMs)) * s.plot.width;
    const e = hoverAt(h, x, s.plot.y + s.plot.height - 20);
    expect('rows' in e ? e.rows[0]?.value : null).toBe(900);
  });
});

const HEALTH = {
  mappings: [
    { match: { kind: 'value', value: 0 }, text: 'Ok', colour: { role: 'state', state: 'ok' } },
    {
      match: { kind: 'value', value: 1 },
      text: 'Down',
      colour: { role: 'state', state: 'failing' },
    },
  ],
} as unknown as Partial<VisSpec>;
const row = (at: Labelled['at']): Labelled[] => [{ labels: { job: 'api' }, at }];
const RED = colour.dark.failing;

describe('unit:state-newest (#857)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(CASES.flatMap((c) => [[...c, false] as const, [...c, true] as const]))(
    'over %i min on %i px (covers its step: %s) a state that has just begun is seen, named and on the page marker',
    (minutes, width, perStep) => {
      vi.useFakeTimers({ now: TO + 900 });
      const keys = document.createElement('div');
      const since = TO - 1_000;
      const { h, s } = chart(
        'stateTimeline',
        minutes,
        width,
        row((t) => (t >= since ? 1 : 0)),
        {
          perStep,
          spec: HEALTH,
          keys,
        },
      );
      expect(s.states?.pageWorst).toEqual(['failing']);
      expect(s.facts?.current?.text).toBe('Down');
      const x = s.plot.x + s.plot.width - 1.5;
      const e = hoverAt(h, x, s.plot.y + 10);
      if (!('item' in e) || e.item.kind !== 'segment') throw new Error('no segment');
      expect(e.item.part.text).toBe('Down');
      expect(e.item.displayed.state).toBe('failing');
      // Its own time, never one ahead of now.
      expect(e.item.atMs).toBeLessThanOrEqual(TO + 900);
      expect(e.item.atMs).toBeGreaterThan(TO - 7 * H);
      // At least 3 px of its colour at the right edge.
      const drawn = h.layer().ops.filter((o) => o.op === 'fill' && o.path !== null && o.path[0] + o.path[2] >= s.plot.x + s.plot.width - 0.01 && o.path[2] < s.plot.width); // prettier-ignore
      expect(drawn.length).toBeGreaterThan(0);
      expect(drawn.at(-1)?.path?.[2]).toBeGreaterThanOrEqual(3);
      key(keys, 'End');
      h.flush();
      const k = h.hover.at(-1);
      expect(k !== null && k !== undefined && 'item' in k && k.item.kind === 'segment' ? k.item.part.text : null).toBe('Down'); // prettier-ignore
    },
  );

  it('a value that covers its step stands over that step; one of a moment goes on from it', () => {
    const { h, s, stepMs, w } = chart('stateTimeline', 15, 500, row((t) => (t === Math.floor((TO - 5 * M) / 15_000) * 15_000 ? 1 : 0)), { perStep: true, spec: HEALTH }); // prettier-ignore
    const t = Math.floor((TO - 5 * M) / 15_000) * 15_000;
    const x = (ms: number) => s.plot.x + ((ms - w.fromMs) / (w.toMs - w.fromMs)) * s.plot.width;
    const at = (ms: number, c: Harness) => {
      const e = hoverAt(c, x(ms), s.plot.y + 10);
      return 'item' in e && e.item.kind === 'segment' ? e.item.part.text : null;
    };
    expect([at(t - stepMs / 2, h), at(t + stepMs / 2, h)]).toEqual(['Down', 'Ok']);
    const b = chart('stateTimeline', 15, 500, row((q) => (q === t ? 1 : 0)), { perStep: false, spec: HEALTH }); // prettier-ignore
    expect([at(t - stepMs / 2, b.h), at(t + stepMs / 2, b.h)]).toEqual(['Ok', 'Down']);
  });

  it('a row and its page marker agree about a sample before the window', () => {
    const minutes = 15;
    const from = TO - minutes * M;
    const { s } = chart('stateTimeline', minutes, 500, row((t) => (t <= from ? 1 : 0)), { perStep: true, spec: HEALTH }); // prettier-ignore
    expect(s.states?.pageWorst).toEqual([null]);
  });

  /**
   * What is left on the first row after every draw call, per quarter of a CSS px: the state whose colour covers it,
   * `grey` for a reduction, null for nothing.
   */
  function left(h: Harness, s: ReturnType<typeof last>, on = h.layer()): (string | null)[] {
    const out: (string | null)[] = Array.from({ length: Math.round(s.plot.width * 4) }, () => null);
    const y = s.plot.y + 14;
    for (const o of on.ops) {
      const box = o.op === 'fillRect' ? o.args.map(Number) : o.op === 'fill' ? o.path : null;
      if (box === null) continue;
      const [x = 0, top = 0, bw = 0, bh = 0] = box;
      if (!(top <= y && top + bh > y) || bh > 40 || bw < 0.75) continue;
      const ink = [o.fillStyle, ...(o.stops ?? []).map((q) => q[1])];
      const is = (c: string) => ink.some((q) => typeof q === 'string' && q.toUpperCase() === c.toUpperCase()); // prettier-ignore
      const what = is(RED) ? 'Down' : is(colour.dark.ok) ? 'Ok' : is(colour.dark.watch) ? 'Slow' : is(colour.dark.reduced) ? 'grey' : null; // prettier-ignore
      if (what === null) continue;
      for (let k = 0; k < out.length; k++) {
        const at = s.plot.x + (k + 0.5) / 4;
        if (at >= x && at < x + bw) out[k] = what;
      }
    }
    return out;
  }
  const px = (row1: readonly (string | null)[], what: string) =>
    row1.filter((c) => c === what).length / 4;
  const named = (h: Harness, x: number, s: ReturnType<typeof last>) => {
    pointer(h.canvas, 'pointermove', x, s.plot.y + 10);
    h.flush();
    const e = h.hover.at(-1);
    return e !== null && e !== undefined && 'item' in e && e.item.kind === 'segment'
      ? e.item
      : null;
  };
  const minutesAgo = (t: number) => (TO - t) / M;

  it.each([
    [24 * 60, 300],
    [24 * 60, 500],
    [30 * 24 * 60, 300],
    [30 * 24 * 60, 1200],
  ] as const)(
    'over %i min on %i px one bad step among healthy ones keeps 2 px of its colour, and the pointer names it there',
    (minutes, width) => {
      for (let k = 1; k <= 20; k++) {
        const bad = TO - ((k - 0.37) / 21) * minutes * M;
        const { h, s } = chart('stateTimeline', minutes, width, row((t, step) => (bad > t - step && bad <= t ? 1 : 0)), { perStep: true, spec: HEALTH }); // prettier-ignore
        const seen = left(h, s);
        expect(px(seen, 'Down')).toBeGreaterThanOrEqual(2);
        const x = s.plot.x + (seen.indexOf('Down') + 4) / 4;
        for (const at of [x - 0.9, x, x + 0.7]) {
          const item = named(h, at, s);
          expect(item?.part.text).toBe('Down');
          expect(item?.part.fromMs).toBeLessThan(bad);
          expect(item?.part.toMs).toBeGreaterThanOrEqual(bad);
        }
        expect(s.states?.widened).toBe(true);
      }
    },
  );

  it.each([
    [24 * 60, 500, 40, 36, 14, 6],
    [24 * 60, 500, 3, 1, 0, 0],
    [30 * 24 * 60, 300, 400, 200, 90, 60],
  ] as const)(
    'over %i min on %i px a failure that has just ended is still seen beside the newest state',
    (minutes, width, a, b, c, d) => {
      const at = (t: number) => (minutesAgo(t) <= a && minutesAgo(t) >= b) || (c > 0 && minutesAgo(t) <= c && minutesAgo(t) >= d) ? 1 : 0; // prettier-ignore
      const { h, s } = chart('stateTimeline', minutes, width, row(at), { spec: HEALTH });
      const seen = left(h, s);
      expect(seen.at(-1)).toBe('Ok');
      expect(seen.at(-7)).toBe('Ok');
      const tail = seen.slice(-14 * 4);
      // 2 px, or 1 where another failure is nearer than 8 px.
      expect(px(tail, 'Down')).toBeGreaterThanOrEqual(c > 0 && minutes === 24 * 60 ? 2 : 1);
      const x = s.plot.x + s.plot.width - (seen.length - seen.lastIndexOf('Down') - 0.5) / 4;
      const item = named(h, x, s);
      expect(item?.part.text).toBe('Down');
      expect(minutesAgo(item?.part.toMs ?? NaN)).toBeLessThan(
        (c > 0 ? d : b) + (minutes / width) * 5,
      );
    },
  );

  it('the newest state has all of its own time, drawn and under the pointer', () => {
    const spec = { mappings: [...(HEALTH as { mappings: unknown[] }).mappings, { match: { kind: 'value', value: 2 }, text: 'Slow', colour: { role: 'state', state: 'watch' } }] } as unknown as Partial<VisSpec>; // prettier-ignore
    const at = (t: number) => (minutesAgo(t) <= 15 ? 1 : minutesAgo(t) <= 18 ? 2 : 0);
    const { h, s } = chart('stateTimeline', 24 * 60, 500, row(at), { spec });
    const x = (min: number) => s.plot.x + (1 - min / (24 * 60)) * s.plot.width;
    for (let min = 14; min > 0; min -= 1) expect(named(h, x(min), s)?.part.text).toBe('Down');
    const own = (15 / (24 * 60)) * s.plot.width;
    expect(px(left(h, s).slice(-Math.floor(own * 4)), 'Down')).toBeGreaterThanOrEqual(own - 0.5);
  });

  it.each([
    [5, 500],
    [24 * 60, 500],
    [30 * 24 * 60, 300],
  ] as const)(
    'over %i min on %i px the newest state stays, however long after the request the answer is planned',
    (minutes, width) => {
      // The answer took 3 s and 4 min; then its series is isolated, minutes later.
      for (const [late, isolated] of [
        [3_000, undefined],
        [4 * M, undefined],
        [20 * M, '0000000000000001'],
      ] as const) {
        vi.useFakeTimers({ now: TO + late });
        const o = { spec: HEALTH, ...(isolated === undefined ? {} : { isolated }) };
        const { h, s } = chart(
          'stateTimeline',
          minutes,
          width,
          row((t) => (t >= TO ? 1 : 0)),
          o,
        );
        expect(s.states?.pageWorst).toEqual(['failing']);
        expect(s.facts?.current?.text).toBe('Down');
        const item = named(h, s.plot.x + s.plot.width - 1, s);
        expect(item?.part.text).toBe('Down');
        // Read for the window's end.
        expect(item?.atMs).toBe(TO);
        // Drawn wider than it lasted: said.
        expect(s.states?.widened).toBe(true);
      }
    },
  );

  it('a value that covers its step is not the newest when that step lies after the window', () => {
    const { h, s, stepMs } = chart('stateTimeline', 15, 500, row((t) => (t >= TO ? 1 : 0)), { perStep: true, spec: HEALTH }); // prettier-ignore
    // Held data, the window's end back on the grid, at the start of the bad step.
    const end = Math.floor(TO / stepMs) * stepMs;
    h.frame.setTimeWindow({ fromMs: end - 15 * M, toMs: end });
    h.flush();
    expect(s.states?.pageWorst).toEqual(['failing']);
    expect(last(h).states?.pageWorst).toEqual([null]);
    expect(px(left(h, last(h)), 'Down')).toBe(0);
  });

  it('nothing after the end of a past window is its newest state', () => {
    // Now is an hour later; and a live chart panned back.
    vi.useFakeTimers({ now: TO + 60 * M });
    const past = chart(
      'stateTimeline',
      15,
      500,
      row((t) => (t >= TO ? 1 : 0)),
      { spec: HEALTH, past: true },
    );
    expect(past.s.states?.pageWorst).toEqual([null]);
    expect(past.s.facts?.current?.text).toBe('Ok');
    expect(px(left(past.h, past.s), 'Down')).toBe(0);
    vi.useFakeTimers({ now: TO + 900 });
    const live = chart(
      'stateTimeline',
      24 * 60,
      500,
      row((t) => (t >= TO ? 1 : 0)),
      { spec: HEALTH },
    );
    expect(live.s.states?.pageWorst).toEqual(['failing']);
    live.h.frame.setTimeWindow({ fromMs: live.w.fromMs - 2 * H, toMs: TO - 2 * H });
    live.h.flush();
    expect(last(live.h).states?.pageWorst).toEqual([null]);
  });

  it('many bad steps close together keep room for the healthy time between them', () => {
    // 3 % of the steps, spread: at 2 px each they coloured a quarter of the row.
    const rnd = randomInts(1);
    const bad = new Set<number>();
    const { h, s } = chart('stateTimeline', 24 * 60, 500, row((t) => {
      if (rnd(1000) < 30) bad.add(t);
      return bad.has(t) ? 1 : 0;
    }), { perStep: true, spec: HEALTH }); // prettier-ignore
    const share = px(left(h, s), 'Down') / s.plot.width;
    expect(share).toBeGreaterThan(0.03);
    expect(share).toBeLessThan(0.17);
  });

  /** Every state a frame can be in. The answer is down at its newest point only, so nothing else can say so. */
  describe('in every state of the frame', () => {
    const SIZES = [
      [15, 500],
      [24 * 60, 500],
      [30 * 24 * 60, 300],
    ] as const;
    const LATER = [5_000, 10_000, 30_000];
    const downFrom = (t0: number) => row((t) => (t >= t0 ? 1 : 0));
    const o = { spec: HEALTH, clock: true };
    const start = (minutes: number, width: number, down = TO) =>
      chart('stateTimeline', minutes, width, downFrom(down), o);
    const after = (minutes: number, ms: number) => ({
      fromMs: TO + ms - minutes * M,
      toMs: TO + ms,
    });
    /** A refresh `ms` later whose answer is in. */
    const refresh = (h: Harness, minutes: number, width: number, ms: number) => {
      const w = after(minutes, ms);
      h.frame.setTimeWindow(w, 'follow');
      h.frame.setData(answer('stateTimeline', w, width, downFrom(TO + ms), o).data);
      return w;
    };
    const says = (h: Harness, s: ReturnType<typeof last>) => ({
      seen: px(left(h, s).slice(-6 * 4), 'Down') >= 2,
      marker: last(h).states?.pageWorst[0] ?? null,
      now: last(h).facts?.current?.text,
    });
    const DOWN = { seen: true, marker: 'failing', now: 'Down' };
    const OK = { seen: false, marker: null, now: 'Ok' };

    /** Every frame until the window lands: is the newest state on the canvas it was drawn on? */
    const glide = (h: Harness, s: ReturnType<typeof last>): boolean[] => {
      const out: boolean[] = [];
      for (let k = 0; k < 40 && h.queued() > 0; k++) {
        h.layer().clearOps();
        h.visible().clearOps();
        h.flush();
        for (const on of [h.layer(), h.visible()]) {
          const seen = left(h, s, on);
          if (seen.some((c) => c !== null)) out.push(px(seen.slice(-6 * 4), 'Down') >= 2);
        }
        h.advance(25);
      }
      return out;
    };

    it.each(SIZES)('%i min, %i px: a refresh, frame by frame', (minutes, width) => {
      for (const ms of LATER) {
        const { h, s } = start(minutes, width, Infinity);
        expect(says(h, s)).toEqual(OK);
        const w = refresh(h, minutes, width, ms);
        const frames = glide(h, s);
        expect(frames.length).toBeGreaterThan(FOLLOW_MS / 25 - 2);
        expect(frames.filter((x) => !x)).toEqual([]);
        expect(last(h).toMs).toBe(w.toMs);
        expect(last(h).states?.pageWorst).toEqual(['failing']);
      }
    });

    it.each(SIZES)(
      '%i min, %i px: the old answer keeps it until the new one is in, and when that is refused',
      (minutes, width) => {
        const { h, s, stepMs } = start(minutes, width);
        h.frame.setTimeWindow(after(minutes, Math.min(5_000, stepMs)), 'follow');
        h.flush();
        expect(says(h, s)).toEqual(DOWN);
        h.advance(FOLLOW_HOLD_MS);
        const frames = glide(h, s);
        expect(frames.length).toBeGreaterThan(FOLLOW_MS / 25 - 2);
        expect(frames.filter((x) => !x)).toEqual([]);
        expect(last(h).toMs).toBeGreaterThan(TO);
        expect(last(h).states?.pageWorst).toEqual(['failing']);
      },
    );

    it.each(SIZES)('%i min, %i px: a refresh with the pointer on the chart', (minutes, width) => {
      for (const ms of LATER) {
        const { h, s } = start(minutes, width, Infinity);
        const x = s.plot.x + s.plot.width - 1;
        expect(named(h, x, s)?.part.text).toBe('Ok');
        refresh(h, minutes, width, ms);
        h.flush();
        h.advance(10 * FOLLOW_HOLD_MS);
        h.flush();
        // Still the old window; the newest state has its own time.
        expect(last(h).toMs).toBe(TO);
        expect(says(h, s)).toEqual(DOWN);
        const item = named(h, x, s);
        expect(item?.part.text).toBe('Down');
        expect(item?.atMs).toBe(TO + ms);
      }
    });

    const drag = (h: Harness, s: ReturnType<typeof last>) => {
      const x = s.plot.x + s.plot.width / 2;
      const y = s.plot.y + 10;
      pointer(h.canvas, 'pointerdown', x, y, { shiftKey: true });
      pointer(h.canvas, 'pointermove', x + 60, y, { shiftKey: true, buttons: 1 });
      h.flush();
      expect(last(h).toMs).toBeLessThan(TO);
      return () => {
        pointer(h.canvas, 'pointerup', x + 60, y, { shiftKey: true });
        h.flush();
      };
    };

    it('a pan drops it, under the hand and after; back at the window it is there again', () => {
      const { h, s, w } = start(15, 500);
      const drop = drag(h, s);
      expect(says(h, s)).toEqual(OK);
      drop();
      expect(h.commit.at(-1)?.window?.toMs).toBeLessThan(TO);
      expect(says(h, s)).toEqual(OK);
      h.frame.setTimeWindow(w);
      h.flush();
      expect(says(h, s)).toEqual(DOWN);
    });

    it('a pan while a refresh is held drops it', () => {
      const { h, s } = start(15, 500, Infinity);
      named(h, s.plot.x + 50, s);
      refresh(h, 15, 500, 5_000);
      h.flush();
      expect(says(h, s)).toEqual(DOWN);
      drag(h, s);
      expect(says(h, s)).toEqual(OK);
    });

    it.each([
      ['away from the end drops it', 0.5, OK],
      ['about the end keeps it', 1, DOWN],
    ] as const)('a zoom %s', (_n, at, want) => {
      const { h, s } = start(15, 500);
      wheel(h.canvas, s.plot.x + s.plot.width * at - 1e-9, s.plot.y + 10, { deltaY: -300 });
      h.flush();
      expect(last(h).fromMs).toBeGreaterThan(s.fromMs);
      expect(says(h, s)).toEqual(want);
    });

    it('a value read exactly at the end of a fixed window holds there, one after it does not', () => {
      const end = Date.UTC(2026, 0, 5, 12);
      for (const [toMs, want] of [
        [end, DOWN],
        [end - 1_000, OK],
      ] as const) {
        const w = { fromMs: end - H, toMs };
        const h = harness(Canvas2DEngine, {});
        const plan = answer('stateTimeline', w, 500, downFrom(end), { ...o, past: true });
        h.frame.setSpec(plan.spec);
        h.frame.setData(plan.data);
        h.frame.setTimeWindow(w);
        h.frame.resize(500, 200, 1);
        h.flush();
        expect(says(h, last(h))).toEqual(want);
      }
    });
  });
});
