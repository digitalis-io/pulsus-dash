/**
 * `unit:field-surfaces` (#565 part C; T28-001, T28-003): a tile's, bar's or slice's value is one text
 * wherever it stands: on the canvas, in the tooltip, for a screen reader, in the table view and in the
 * Inspector. The CSV keeps the raw number.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec, DataVisKind } from '../api/types';
import { fieldInfosOf } from '../boards/panelFields';
import { bargaugeView, categoryView, pieView } from '../boards/panelRun';
import { EMPTY_COVERAGE } from '../data/frames';
import { valueText } from '../engine/canvas2d/barLayout';
import { gaugeValueText } from '../engine/canvas2d/gaugeLayout';
import { inspectorModel } from '../inspector/model';
import type { InspectorTarget } from '../inspector/types';
import { instant } from '../test/categoryFixtures';
import { renderChart } from '../test/chartFrameKit';
import { fakeEngine } from '../test/fakeEngine';
import { installResizeObserver, resizeOf } from '../test/fakeResizeObserver';
import { pEnv, pRequest } from '../test/inspectorKit';
import { barAction } from '../vis/barAction';
import type { ExploreResult } from '../vis/autovis';
import { fitBarchart } from '../vis/barchart';
import { fitBargauge } from '../vis/bargauge';
import { bulletPlan, gaugePlan } from '../vis/gauge';
import { panelUnits } from '../vis/units';
import { BarList } from './BarList';
import { PieChart } from './PieChart';
import { StatTiles, tileLines, tileTarget } from './StatTiles';

type NonString = Exclude<ExploreResult, { kind: 'string' }>;
const W = { fromMs: 0, toMs: 3_600_000 };
const R = instant([
  { labels: { n: 'a' }, value: 1.23456 },
  { labels: { n: 'b' }, value: 2 },
  { labels: { n: 'gone' }, value: NaN },
]) as NonString;
const TWO = instant([
  { labels: { n: 'a' }, value: 1.23456 },
  { labels: { n: 'b' }, value: 2 },
]) as NonString;
const SIZE = { width: 400, height: 300 };
const measure = (s: string): number => 6 * Array.from(s).length;
const SHOWN = '1.235 s';
const vis = (kind: DataVisKind): DataPanelSpec['vis'] => ({
  kind,
  unit: { id: 'seconds' },
  legendFormat: '{{n}}',
  options: { sort: 'none' },
  fields: { defaults: { decimals: 3, noValue: 'gone away' } },
});
const inspected = (target: InspectorTarget): string =>
  inspectorModel(pRequest({ target }), pEnv()).primary;

beforeEach(() => {
  installResizeObserver();
});

describe('one format on every surface', () => {
  it.each(['gauge', 'bullet'] as const)('%s', (kind) => {
    const v = vis(kind);
    const plan = (kind === 'gauge' ? gaugePlan : bulletPlan)(R, {
      title: 'T',
      unit: panelUnits(v, kind, false).value,
      options: v.options,
      thresholds: null,
      legendFormat: '{{n}}',
      base: null,
      fields: { vis: v, sources: { all: { ref: 'A', rateApplied: false } } },
    });
    const tile = plan.all[0];
    if (tile === undefined) throw new Error('no tile');
    render(
      <StatTiles
        spec={plan.spec}
        tiles={plan.all}
        coverage={EMPTY_COVERAGE}
        size={{ x: 0, y: 0, ...SIZE }}
        hostRef={createRef()}
        selected={new Set()}
        window={W}
        onInspect={vi.fn()}
      />,
    );
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      `a: ${SHOWN}`,
      'b: 2.000 s',
      'gone: gone away',
    ]);
    expect(tileLines(plan.spec, tile, null)[1]).toBe(SHOWN);
    expect(plan.rows.rows[0]?.cells[1]).toBe(SHOWN);
    expect(plan.rows.rows[0]?.csv?.[1]).toBe('1.23456');
    expect(plan.rows.rows[2]?.cells[1]).toBe('gone away');
    expect(inspected(tileTarget(tile, plan.spec, W))).toBe(SHOWN);
  });

  it('bar gauge', () => {
    const view = bargaugeView(R, {
      title: 'T',
      rateApplied: false,
      panelVis: vis('bargauge'),
      lang: 'promql',
    });
    if (view.kind !== 'bargauge') throw new Error(view.kind);
    const fit = fitBargauge(view.model, SIZE, measure);
    if (fit.notice !== null) throw new Error(fit.notice);
    expect(fit.data.categories.map((r) => gaugeValueText(r, fit.spec))).toEqual([
      SHOWN,
      '2.000 s',
      'gone away',
    ]);
    render(<BarList id="l" spec={fit.spec} data={fit.data} active={null} selected={new Set()} />);
    expect(screen.getAllByRole('option')[0]).toHaveTextContent(`a: ${SHOWN}`);
    expect(fit.rows.rows[0]?.cells[1]).toBe(SHOWN);
    expect(fit.rows.rows[0]?.csv?.[1]).toBe('1.23456');
    expect(inspected(clickOn(view.model))).toBe(SHOWN);
  });

  it('bar chart', () => {
    const view = categoryView(R, {
      title: 'T',
      rateApplied: false,
      panelVis: vis('barchart'),
      lang: 'promql',
      baseline: undefined,
    });
    if (view.kind !== 'category') throw new Error(view.kind);
    const fit = fitBarchart(view.model, SIZE, measure);
    if (fit.notice !== null) throw new Error(fit.notice);
    expect(fit.data.categories.map((r) => valueText(r, fit.spec))).toEqual([
      SHOWN,
      '2.000 s',
      'gone away',
    ]);
    render(<BarList id="l" spec={fit.spec} data={fit.data} active={null} selected={new Set()} />);
    expect(screen.getAllByRole('option')[2]).toHaveTextContent('gone: gone away');
    expect(fit.rows.rows[0]?.cells[1]).toBe(SHOWN);
    expect(inspected(clickOn(view.model))).toBe(SHOWN);
  });

  it('pie', () => {
    const view = pieView(TWO, {
      title: 'T',
      rateApplied: false,
      panelVis: vis('pie'),
      lang: 'promql',
    });
    if (view.kind !== 'pie') throw new Error(view.kind);
    expect(fieldInfosOf(view)?.map((f) => f.shownName)).toEqual(['a', 'b']);
    renderChart(fakeEngine(), <PieChart model={view.model} title="T" onNarrow={vi.fn()} />);
    act(() => {
      resizeOf(document.querySelector('[data-pie-area]') as Element, 200, 200);
    });
    const entry = document.querySelector('[data-legend-key]') as HTMLElement;
    expect(entry).toHaveTextContent(SHOWN);
    expect(screen.getAllByRole('option')[0]).toHaveTextContent(SHOWN);
    fireEvent.focus(entry);
    expect(inspected(clickOn(view.model))).toBe(SHOWN);
  });
});

/** The Inspector target of a click on the first row of `model`. */
function clickOn(model: Parameters<typeof barAction>[1]['model']): InspectorTarget {
  const action = barAction(
    { keys: [model.all[0]?.key ?? ''], gesture: 'click', source: 'pointer' },
    {
      model,
      surface: 'board',
      filters: [],
      origin: { surface: 'board', panelId: 'p', title: 'T', query: null, unit: null },
      window: W,
    },
  );
  if (action.kind !== 'click') throw new Error(action.kind);
  return action.target;
}
