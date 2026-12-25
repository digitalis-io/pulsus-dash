// #857: from the step asked for to the drawn chart: a heatmap's column and a state timeline's run stand over
// the time they are about, and the newest one is seen at every range and width.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExploreResult } from '../../vis/autovis';
import type { FrameData, HoverEvent, SelectEvent, VisSpec } from '../api';
import { harness, key, pointer, type Harness } from '../../test/engineHarness';
import { last } from '../../test/cameraKit';
import { chartGrid } from '../../data/step';
import { framePlan } from '../../vis/framePlan';
import { panelUnits } from '../../vis/units';
import { colour, sequentialRamp } from '../../styles/tokens';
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

function chart(
  vis: 'heatmap' | 'stateTimeline',
  minutes: number,
  width: number,
  series: readonly Labelled[],
  o: { perStep?: boolean; spec?: Partial<VisSpec>; keys?: HTMLElement } = {},
) {
  const w = { fromMs: TO - minutes * M, toMs: TO };
  const g = chartGrid(w.fromMs, w.toMs, width, false);
  if (g === null) throw new Error('no grid');
  const n = Math.round((g.endMs - g.startMs) / g.stepMs) + 1;
  const ts = Float64Array.from({ length: n }, (_, i) => g.startMs + i * g.stepMs);
  const r = {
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
  const plan = framePlan(vis, r, {
    isolatedKey: null,
    title: 'T',
    units: panelUnits(undefined, vis, false),
    ...(o.perStep === undefined ? {} : { perStep: o.perStep }),
  });
  if (plan.spec === null || plan.data === null) throw new Error('no plan');
  const h = harness(Canvas2DEngine, o.keys === undefined ? {} : { keyTarget: o.keys });
  const sel: SelectEvent[] = [];
  h.frame.on('select', (e) => sel.push(e));
  h.frame.setSpec({ ...plan.spec, ...o.spec } as VisSpec);
  h.frame.setData(plan.data satisfies FrameData);
  h.frame.setTimeWindow(w);
  h.frame.resize(width, 200, 1);
  h.flush();
  return { h, sel, s: last(h), stepMs: g.stepMs, w };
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
      const drawn = h.layer().ops.filter((o) => o.op === 'fill' && o.path !== null && (o.path[0] ?? 0) + (o.path[2] ?? 0) >= s.plot.x + s.plot.width - 0.01 && (o.path[2] ?? 0) < s.plot.width); // prettier-ignore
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

  it.each([
    [24 * 60, 500],
    [30 * 24 * 60, 300],
  ] as const)(
    'over %i min on %i px a bad step narrower than a pixel is seen in its colour',
    (minutes, width) => {
      const bad = TO - 0.4 * minutes * M;
      const { h, s } = chart('stateTimeline', minutes, width, row((t, step) => (bad > t - step && bad <= t ? 1 : 0)), { perStep: true, spec: HEALTH }); // prettier-ignore
      const x = s.plot.x + 0.6 * s.plot.width;
      const cells = h.layer().ops.filter((o) => o.op === 'fillRect' && o.fillStyle === RED && Math.abs(Number(o.args[0]) - x) < 4); // prettier-ignore
      expect(cells).toHaveLength(1);
      expect(Number(cells[0]?.args[2])).toBeGreaterThanOrEqual(2);
      expect(Number(cells[0]?.args[3])).toBeGreaterThan(8);
    },
  );
});
