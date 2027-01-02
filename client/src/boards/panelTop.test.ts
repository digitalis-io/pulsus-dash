/**
 * `unit:panel-shown` (VIZ-153, T07-044): what a board's panel shows of its series: the highest of each query, what is left out of a
 * stack, the range of all. The colours and the lists stay the same.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../api/types';
import type { SeriesFrame } from '../data/frames';
import { EMPTY_COMPLETENESS } from '../test/histogramFixtures';
import { plannedAs, ser } from '../test/exploreTestKit';
import type { ExploreResult } from '../vis/autovis';
import { categoryView, legendRows, pieView, seriesFrameView } from './panelRun';
import { shownTable } from './panelMarks';
import { shownView } from './panelTop';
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
    expect(last?.name).toBe('Other (11)');
    // 1 to 10, and the one without a value.
    expect([...(last?.values ?? [])]).toEqual([55, 55]);
    expect(drawn(view)).toHaveLength(21);
    expect(legendRows(view.result, null, view.spec).at(-1)).toMatchObject({
      name: 'Other (11)',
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
    expect(rows.at(-1)).toMatchObject({ name: 'Other (21)', value: 210, colourIndex: 8 });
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
    expect(shownTable([run(r), run(r)], 'top10', vis)).toBeNull();
    expect(shownTable([run(r)], 'top10', { kind: 'table', options: { rows: 'time' } })).toBeNull();
  });
});
