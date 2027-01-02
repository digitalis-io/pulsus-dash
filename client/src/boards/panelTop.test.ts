/**
 * `unit:panel-shown` (VIZ-153, T07-044): what a board's panel shows of its series: the highest of each query, what is left out of a
 * stack, the range of all. The colours and the lists stay the same.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../api/types';
import type { SeriesFrame } from '../data/frames';
import { EMPTY_COMPLETENESS } from '../test/histogramFixtures';
import { plannedAs, ser } from '../test/exploreTestKit';
import type { ExploreResult } from '../vis/autovis';
import { categoryView, legendRows, panelFrame, pieView, seriesFrameView } from './panelRun';
import { shownTable } from './panelMarks';
import { shownView } from './panelTop';
import type { FieldSources } from '../vis/fields';
import * as highest from '../vis/highest';
import { drawnOf, styleGroups } from '../vis/style';
import type { Shown } from './shown';
import type { TableRef } from './tableData';

type Vis = DataPanelSpec['vis'];
/** pod 1 to 30, each with its number as its value; the last without one. */
const pods = [
  ...Array.from({ length: 30 }, (_, i) => ser(i + 1, { pod: `p${String(i + 1)}` }, [i + 1, i + 1])),
  ser(31, { pod: 'none' }, [NaN, NaN]),
];
const result = (series: readonly SeriesFrame[] = pods) =>
  ({
    kind: 'series',
    source: 'range',
    stepMs: 15_000,
    series,
    completeness: EMPTY_COMPLETENESS,
  }) as const satisfies ExploreResult;
const r = result();
const of = (vis: Vis & { kind: 'line' | 'bars' }, shown: Shown, by?: Map<string, string>) => {
  const whole = seriesFrameView(vis.kind, r, vis, 'T');
  const out = shownView(
    whole,
    shown,
    vis,
    by === undefined
      ? undefined
      : {
          all: { ref: 'A', rateApplied: false },
          byKey: new Map([...by].map(([k, ref]) => [k, { ref: ref as 'A', rateApplied: false }])),
        },
  );
  if (whole.kind !== 'frame' || out.view.kind !== 'frame') throw new Error('no frame');
  return { whole, view: out.view, of: out.of };
};
const drawn = (v: ReturnType<typeof of>['view']): SeriesFrame[] =>
  v.data.kind === 'series' ? [...v.data.series] : [];
const names = (v: ReturnType<typeof of>['view']) => drawn(v).map((s) => s.name ?? s.labels['pod']);

describe('unit:panel-shown', () => {
  it('a line has its ten highest, in their order and in the colours they had', () => {
    const { whole, view, of: said } = of({ kind: 'line' }, 'top10');
    expect(names(view)).toEqual(Array.from({ length: 10 }, (_, i) => `p${String(i + 21)}`));
    expect(said).toMatchObject({ n: 30, drawn: 10, each: false, by: 'mean' });
    expect(view.spec).toBe(whole.spec);
    const before = new Map(
      legendRows(whole.result, null, whole.spec).map((x) => [x.key, x.colourIndex]),
    );
    const after = legendRows(view.result, null, view.spec);
    expect(after).toHaveLength(10);
    expect(after.every((x) => before.get(x.key) === x.colourIndex)).toBe(true);
  });

  it('gives a renderer the same lists again, and all of them for All', () => {
    const [a, b] = [of({ kind: 'line' }, 'top10').view, of({ kind: 'line' }, 'top10').view];
    expect(drawn(a)).toHaveLength(10);
    expect(a.data).toBe(b.data);
    const all = of({ kind: 'line' }, 'all');
    expect(all.view).toBe(all.whole);
    expect(all.of).toMatchObject({ n: 30, drawn: 30 });
    // Of no more than there are nothing is left out.
    expect(of({ kind: 'line' }, 'top50').of).toMatchObject({ n: 30, drawn: 30 });
  });

  it.each([
    ['bars', { kind: 'bars' } as const],
    ['stacked lines', { kind: 'line', options: { stack: 'normal' } } as const],
  ])('%s keep their total: what is left out is one more part', (_, vis) => {
    const { view, of: said } = of(vis, 'top20');
    const last = drawn(view).at(-1);
    // 1 to 10; the one without a value is none of them.
    expect(last?.name).toBe('Other (10)');
    expect([...(last?.values ?? [])]).toEqual([55, 55]);
    expect(drawn(view)).toHaveLength(21);
    expect(legendRows(view.result, null, view.spec).at(-1)).toMatchObject({
      name: 'Other (10)',
      colourIndex: 8,
    });
    expect(said?.choices).not.toContain('range');
  });

  it('each query has a top, and a range, of its own', () => {
    const by = new Map(pods.map((s, i) => [s.key, i < 15 ? 'A' : 'B']));
    const top = of({ kind: 'line' }, 'top10', by);
    expect(top.of).toMatchObject({ n: 30, drawn: 20, each: true });
    expect(names(top.view).slice(0, 2)).toEqual(['p6', 'p7']);
    const { view } = of({ kind: 'line' }, 'range', by);
    expect(legendRows(view.result, null, view.spec).map((x) => [x.name, x.mean])).toEqual([
      ['A · Highest', 15],
      ['A · Average', 8],
      ['A · Lowest', 1],
      ['B · Highest', 30],
      ['B · Average', 23],
      ['B · Lowest', 16],
    ]);
  });

  it('a range is three lines in one colour with the card of all three', () => {
    const { view, of: said } = of({ kind: 'line' }, 'range');
    expect(names(view)).toEqual(['Lowest', 'Highest', 'Average']);
    expect(said).toMatchObject({ n: 30 });
    expect(view.spec).toMatchObject({ tooltip: { mode: 'all', of: '30 series' } });
    expect(new Set(legendRows(view.result, null, view.spec).map((x) => x.colourIndex)).size).toBe(
      1,
    );
    const hidden = of({ kind: 'line', options: { tooltip: { mode: 'hidden' } } }, 'range');
    expect(hidden.view.spec).toMatchObject({ tooltip: { mode: 'hidden' } });
  });

  it('lines of two axes are two ranges', () => {
    const vis = {
      kind: 'line',
      axes: { right: {} },
      fields: {
        overrides: [{ match: { by: 'name', name: 'p1' }, set: { axisPlacement: 'right' } }],
      },
      legendFormat: '{{pod}}',
    } as const satisfies Vis;
    const { view } = of(vis, 'range');
    const spec = view.spec.kind === 'line' ? view.spec : null;
    expect(legendRows(view.result, null, view.spec).map((x) => x.name)).toEqual(
      ['left', 'right']
        .flatMap((a) => ['Highest', 'Average', 'Lowest'].map((side) => `${a} axis · ${side}`))
        .sort((a, b) => Number(b.startsWith('right')) - Number(a.startsWith('right'))),
    );
    expect(Object.values(spec?.seriesStyle ?? {}).filter((x) => x.axis === 'right')).toHaveLength(
      3,
    );
  });

  it('bars, and a pie that is too many parts, by the value that shows', () => {
    const o = { title: 'T', rateApplied: false, lang: 'promql' as const };
    const bar = { kind: 'barchart', options: { reducer: 'max' } } as const satisfies Vis;
    const view = categoryView(r, { ...o, panelVis: bar, baseline: undefined });
    const top = shownView(view, 'top10', bar);
    expect(top.of).toMatchObject({ n: 30, drawn: 10, by: 'max' });
    expect(top.view.kind === 'category' && top.view.model.all.map((x) => x.value)).toEqual([
      30, 29, 28, 27, 26, 25, 24, 23, 22, 21,
    ]);
    const pie = { kind: 'pie' } as const;
    const parts = shownView(pieView(r, { ...o, panelVis: pie }), 'top10', pie);
    const rows = parts.view.kind === 'category' ? parts.view.model.all : [];
    expect(rows).toHaveLength(11);
    expect(rows.at(-1)).toMatchObject({ name: 'Other (20)', value: 210, colourIndex: 8 });
    // Bars in groups have parts of their own.
    const grouped = { kind: 'barchart', options: { groupBy: 'pod' } } as const satisfies Vis;
    const groups = categoryView(r, { ...o, panelVis: grouped, baseline: undefined });
    expect(shownView(groups, 'top10', grouped)).toEqual({ view: groups, of: null });
  });

  it('a table of one query has its highest rows by its first value', () => {
    const run = (x: ExploreResult) =>
      ({
        ref: 'A',
        run: { outcome: { result: x, planned: plannedAs('x') } },
      }) as unknown as TableRef;
    const vis = { kind: 'table', options: { reducers: ['mean', 'last'] } } as const satisfies Vis;
    const top = shownTable([run(r)], 'top10', vis);
    expect(top?.of).toMatchObject({ n: 30, drawn: 10, by: 'mean' });
    const cut = top?.refs[0]?.run.outcome?.result;
    expect(cut?.kind === 'series' && cut.series.map((s) => s.labels['pod'])).toEqual(
      Array.from({ length: 10 }, (_, i) => `p${String(i + 21)}`),
    );
    expect(shownTable([run(r)], 'top10', vis)?.refs[0]?.run.outcome?.result).toBe(cut);
    // By a value that no rank of the source has, as it stands in the column.
    const low = result(
      Array.from({ length: 12 }, (_, i) => ser(i + 1, { pod: `p${String(i + 1)}` }, [i, 50 - i])),
    );
    const sums = { kind: 'table', options: { reducers: ['min'] } } as const satisfies Vis;
    const least = shownTable([run(low)], 'top10', sums);
    expect(least?.of).toMatchObject({ n: 12, drawn: 10, by: 'value', shown: 'top10' });
    const rows = least?.refs[0]?.run.outcome?.result;
    expect(rows?.kind === 'series' && rows.series[0]?.labels['pod']).toBe('p3');
    expect(shownTable([run(r), run(r)], 'top10', vis)).toBeNull();
    expect(shownTable([run(r)], 'top10', { kind: 'table', options: { rows: 'time' } })).toBeNull();
  });
});

/** 30 received and 30 sent, in one list: `rx1` 1, `rx2` 2 and so on, `tx1` 10, `tx2` 20. */
const both = [
  ...Array.from({ length: 30 }, (_, i) => ser(i + 1, { io: `rx${String(i + 1)}` }, [i + 1, 2])),
  ...Array.from({ length: 30 }, (_, i) =>
    ser(i + 101, { io: `tx${String(i + 1)}` }, [(i + 1) * 10, 3]),
  ),
];
const regex = (pattern: string) => ({ by: 'regex', pattern }) as const;
type Line = Vis & { kind: 'line' };
type Overrides = NonNullable<NonNullable<Vis['fields']>['overrides']>;
const line = (overrides: Overrides, options: Vis['options'] = {}): Line => ({
  kind: 'line',
  legendFormat: '{{io}}',
  options,
  fields: { overrides },
});
const show = (vis: Vis & { kind: 'line' | 'bars' }, shown: Shown, series = both, split = false) => {
  const whole = seriesFrameView(vis.kind, result(series), vis, 'T');
  const sources: FieldSources = {
    all: { ref: 'A', rateApplied: false },
    byKey: new Map(
      series.map((s) => [
        s.key,
        { ref: s.labels['io']?.startsWith('tx') ? 'B' : 'A', rateApplied: false },
      ]),
    ),
  };
  const out = shownView(whole, shown, vis, split ? sources : undefined);
  if (whole.kind !== 'frame' || out.view.kind !== 'frame') throw new Error('no frame');
  return { whole, view: out.view, of: out.of };
};
/** How high and how low each axis's piles reach at the first moment. */
const piles = (v: ReturnType<typeof show>['view']) => {
  if (v.data.kind !== 'series' || v.spec.kind !== 'line') throw new Error('no lines');
  const { seriesStyle } = v.spec;
  const { series, bases } = drawnOf(v.data.series, v.spec);
  const ends = { left: [0, 0], right: [0, 0] };
  series.forEach((s, i) => {
    if (bases[i] === null) return;
    const end = ends[seriesStyle?.[s.key]?.axis === 'right' ? 'right' : 'left'];
    end[0] = Math.max(end[0] ?? 0, s.values[0] ?? 0);
    end[1] = Math.min(end[1] ?? 0, s.values[0] ?? 0);
  });
  return ends;
};
const others = (v: ReturnType<typeof show>['view']) =>
  drawn(v).flatMap((s) => (s.name?.startsWith('Other') === true ? [[s.name, s.values[0]]] : []));

describe('unit:panel-shown, of charts whose lines are drawn in several ways', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const mirrored = { match: regex('tx.*'), set: { style: { transform: 'negativeY' } } } as const;

  it.each([false, true])(
    'a mirrored stack keeps its height up and down (two queries: %s)',
    (two) => {
      const { whole, view } = show(line([mirrored], { stack: 'normal' }), 'top10', both, two);
      expect(piles(whole)).toEqual({ left: [465, -4650], right: [0, 0] });
      expect(piles(view)).toEqual(piles(whole));
      expect(others(view)).toEqual(
        two
          ? [
              ['Other (20)', 210],
              ['Other (20), mirrored', 2100],
            ]
          : // The ten highest of the one query are all sent.
            [
              ['Other (30)', 465],
              ['Other (20), mirrored', 2100],
            ],
      );
    },
  );

  it('two axes are two stacks, each with what is left out of it, in its unit', () => {
    const vis = line(
      [{ match: regex('tx.*'), set: { axisPlacement: 'right', unit: { id: 'bytes' } } }],
      {
        stack: 'normal',
      },
    );
    const { whole, view } = show(vis, 'top10', both, true);
    expect(piles(whole)).toEqual({ left: [465, 0], right: [4650, 0] });
    expect(piles(view)).toEqual(piles(whole));
    expect(others(view)).toEqual([
      ['Other (20), left axis', 210],
      ['Other (20), right axis', 2100],
    ]);
    const key = drawn(view).at(-1)?.key ?? '';
    const [spec, was] = [view.spec, whole.spec];
    if (spec.kind !== 'line' || was.kind !== 'line') throw new Error('no line');
    const unit = was.fieldFormat?.[both[31]?.key ?? '']?.unit;
    expect(unit).toBeDefined();
    expect(spec.fieldFormat?.[key]).toEqual({ unit, decimals: null, noValue: null });
  });

  it('lines taken out of the stack are left out without a part', () => {
    const vis = line([{ match: regex('tx.*'), set: { style: { stack: 'none' } } }], {
      stack: 'normal',
    });
    const { whole, view } = show(vis, 'top10', both, true);
    expect(piles(view)).toEqual(piles(whole));
    expect(others(view)).toEqual([['Other (20)', 210]]);
  });

  it('a stack by override alone has its part too, in its style, and no range', () => {
    const style = { stack: 'normal', stackGroup: 'S', fillOpacity: 30 } as const;
    const vis = line([{ match: regex('rx.*'), set: { style } }]);
    const { whole, view, of: said } = show(vis, 'top10', both, true);
    expect(piles(whole).left).toEqual([465, 0]);
    expect(piles(view)).toEqual(piles(whole));
    expect(others(view)).toEqual([['Other (20)', 210]]);
    const last =
      view.spec.kind === 'line' ? view.spec.seriesStyle?.[drawn(view).at(-1)?.key ?? ''] : null;
    expect(last).toMatchObject({ colour: 8, own: { stack: { mode: 'normal', group: 'S' } } });
    expect(said?.choices).not.toContain('range');
  });

  it('values of both signs in one stack are a part above and one below', () => {
    const signs = both.map((s, i) => (i % 2 === 0 ? s : { ...s, values: s.values.map((v) => -v) }));
    for (const mode of ['normal', 'percent'] as const) {
      const { whole, view } = show(line([], { stack: mode }), 'top10', signs);
      const [was, is] = [piles(whole).left, piles(view).left];
      expect(is[0]).toBeCloseTo(was[0] ?? NaN, 9);
      expect(is[1]).toBeCloseTo(was[1] ?? NaN, 9);
      expect(others(view).map(([name]) => name)).toEqual(['Other (20)', 'Other (30), negative']);
    }
    const bars = show({ kind: 'bars' }, 'top10', signs);
    const above = (v: typeof bars.view) =>
      drawn(v).reduce((sum, s) => sum + Math.max(s.values[0] ?? 0, 0), 0);
    expect(above(bars.view)).toBe(above(bars.whole));
  });

  it.each([false, true])('a range of mirrored lines is below zero (two queries: %s)', (two) => {
    const { view } = show(line([mirrored]), 'range', both, two);
    if (view.data.kind !== 'series') throw new Error('no lines');
    const out = drawnOf(view.data.series, view.spec).series;
    expect(Object.fromEntries(out.map((s) => [s.name, s.values[0]]))).toEqual(
      two
        ? {
            'A · Lowest': 1,
            'A · Highest': 30,
            'A · Average': 15.5,
            'B · Lowest': -10,
            'B · Highest': -300,
            'B · Average': -155,
          }
        : {
            Lowest: 1,
            Highest: 30,
            Average: 15.5,
            'mirrored · Lowest': -10,
            'mirrored · Highest': -300,
            'mirrored · Average': -155,
          },
    );
  });

  it.each([null, { lineWidth: 3 }])(
    'lines of the right axis stay plain when a top leaves none on the left (styles on the left: %o)',
    (style) => {
      const right = { match: regex('tx.*'), set: { axisPlacement: 'right' } } as const;
      const left = style === null ? [] : [{ match: regex('rx.*'), set: { style } }];
      const vis = line([right, ...left]);
      const { whole, view } = show(vis, 'top10');
      const styles = (v: typeof view) =>
        v.data.kind === 'series'
          ? new Map(
              styleGroups(
                v.spec,
                v.data.series.map((s) => s.key),
              ).flatMap((g) => g.series.map((i) => [drawn(v)[i]?.key, g.style] as const)),
            )
          : new Map<string | undefined, unknown>();
      const [was, is] = [styles(whole), styles(view)];
      expect(is.size).toBe(10);
      for (const [key, its] of is) expect(its).toEqual(was.get(key));
    },
  );

  it('the chart and its legend count alike after a move within what is held', () => {
    const vis = line([], { stack: 'normal' });
    const whole = seriesFrameView('line', result(both), vis, 'T');
    if (whole.kind !== 'frame') throw new Error('no frame');
    // One that is left out has no value in the second window.
    const fewer = both.map((s, i) => (i === 0 ? { ...s, values: s.values.map(() => NaN) } : s));
    const names = [both, fewer].map((inside) => {
      const { view } = shownView(
        { ...whole, held: whole.result, result: result(inside) },
        'top10',
        vis,
      );
      if (view.kind !== 'frame' || view.result.kind !== 'series') throw new Error('no frame');
      return [drawn(view).at(-1)?.name, view.result.series.at(-1)?.name];
    });
    expect(names).toEqual([
      ['Other (50)', 'Other (50)'],
      ['Other (49)', 'Other (49)'],
    ]);
  });

  it('a side of a range alone has no band', () => {
    const { view } = show(line([]), 'range');
    const [low, high] = drawn(view);
    for (const key of [low?.key ?? '', high?.key ?? '']) {
      const { spec } = panelFrame(view, key);
      expect(spec.kind === 'line' && spec.seriesStyle?.[key]?.own?.fill).toBeNull();
    }
  });

  it('a saved range is all where there is none', () => {
    const bars = show({ kind: 'bars', shown: 'range' }, 'range');
    expect(bars.view).toBe(bars.whole);
    expect(bars.of?.shown).toBe('all');
    expect(show(line([], { stack: 'normal' }), 'range').of?.shown).toBe('all');
    expect(show(line([]), 'range').of?.shown).toBe('range');
  });

  it('ranks for a top alone', () => {
    const fresh = () => both.map((s) => ({ ...s }));
    const rank = vi.spyOn(highest, 'statOf');
    const ranked = vi.spyOn(highest, 'ranked');
    for (const how of ['all', 'range', 'top100'] as const) show(line([]), how, fresh());
    expect(rank).not.toHaveBeenCalled();
    expect(ranked).not.toHaveBeenCalled();
    show(line([]), 'top10', fresh());
    expect(ranked).toHaveBeenCalledTimes(1);
  });
});
