/**
 * `unit:value-mappings` on panels (#423; VIZ-141, T28-005, T22-023): a mapped value is one text wherever it stands, its
 * state counts as any other does, and a list of mappings changes nothing but the values it takes.
 */
import { render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec, DataVisKind, FieldMapping } from '../api/types';
import { StatTiles, tileLines, tileTarget } from '../charts/StatTiles';
import { BarList } from '../charts/BarList';
import { MarkTooltip } from '../charts/MarkTooltip';
import type { Mark } from '../data/frames';
import type { VisSpec } from '../engine/api';
import { valueText } from '../engine/canvas2d/barLayout';
import { gaugeValueText } from '../engine/canvas2d/gaugeLayout';
import { seriesColourIndex } from '../engine/canvas2d/seriesColour';
import { inspectorModel } from '../inspector/model';
import type { InspectorTarget } from '../inspector/types';
import { panelHealth, statIssues } from '../pages/board/PanelFrame';
import { fkey, instant, type InstantSpec } from '../test/categoryFixtures';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { pEnv, pRequest } from '../test/inspectorKit';
import type { ExploreResult } from '../vis/autovis';
import { barAction } from '../vis/barAction';
import { fitBarchart } from '../vis/barchart';
import { fitBargauge } from '../vis/bargauge';
import { fitPie } from '../vis/pie';
import { drawnColours } from '../vis/distinctColours';
import { panelCsv, type PanelRows } from '../vis/reduce';
import { panelView, type PanelView } from './panelRun';
import type { PanelRun } from './usePanelRun';
import { R_A } from '../test/rangeFixtures';

type Vis = DataPanelSpec['vis'];
type FrameView = Extract<PanelView, { kind: 'frame' }>;
const W = { fromMs: 0, toMs: 3_600_000 };
const SIZE = { width: 640, height: 400 };
const measure = (s: string): number => 6 * Array.from(s).length;

const on = (value: number, rest: Omit<FieldMapping, 'match'>): FieldMapping => ({
  match: { kind: 'value', value },
  ...rest,
});
const state = (s: 'ok' | 'watch' | 'failing' | 'unknown') => ({ role: 'state', state: s }) as const;
const UP_DOWN = [
  on(1, { text: 'UP', colour: state('ok') }),
  on(0, { text: 'DOWN', colour: state('failing') }),
];
const above = (value: number): NonNullable<Vis['thresholds']> => ({
  direction: 'above',
  steps: [{ value, state: 'failing', label: '' }],
});

const RUN: PanelRun = {
  text: 'up',
  blocked: null,
  missing: [],
  tooMany: null,
  refusal: null,
  ready: true,
  outcome: null,
  error: null,
  diagnostics: [],
  fetching: false,
  stepMs: 5000,
  expanded: null,
  stream: null,
  placeholder: false,
  retry: () => undefined,
  store: 'off',
  rank: null,
  stale: [],
};
const rows = (...values: readonly number[]): InstantSpec[] =>
  values.map((value, i) => ({ labels: { n: String.fromCharCode(97 + i) }, value }));
const view = (vis: Vis, values: readonly number[], base?: ExploreResult): PanelView =>
  panelView(
    {
      ...RUN,
      outcome: {
        key: ['p'],
        planned: { ...R_A.planned, rateApplied: false, histogram: false },
        result: instant(rows(...values)),
        ...(base === undefined ? {} : { baseline: base }),
      },
    },
    vis,
    'T',
  );
const vis = (kind: DataVisKind, more: Partial<Vis> = {}): Vis => ({
  kind,
  legendFormat: '{{n}}',
  options: { sort: 'none' },
  fields: { defaults: { mappings: UP_DOWN, noValue: 'no data' } },
  ...more,
});
const frame = (v: PanelView): FrameView & { stat: NonNullable<FrameView['stat']> } => {
  if (v.kind !== 'frame' || v.stat === undefined) throw new Error(v.kind);
  return { ...v, stat: v.stat };
};
const inspected = (target: InspectorTarget) => inspectorModel(pRequest({ target }), pEnv());
/** The columns `value`, `state` and `text` of the first row and of the last. */
const table = (r: PanelRows, csv = false) =>
  [r.rows[0], r.rows.at(-1)].map((x) => {
    const cells = csv ? (x?.csv ?? x?.cells) : x?.cells;
    return ['value', 'state', 'text'].map((c) => cells?.[r.columns.indexOf(c)]);
  });

beforeEach(() => {
  installResizeObserver();
});

describe('one text everywhere', () => {
  it.each(['stat', 'gauge', 'bullet'] as const)('%s', (kind) => {
    const v = frame(view(vis(kind), [0, 1, NaN]));
    const spec = v.spec as Extract<VisSpec, { kind: 'stat' }>;
    const tiles = v.stat.all;
    render(
      <StatTiles
        spec={spec}
        tiles={tiles}
        coverage={null}
        size={{ x: 0, y: 0, ...SIZE }}
        hostRef={createRef()}
        selected={new Set()}
        window={W}
        onInspect={vi.fn()}
      />,
    );
    const [a, , c] = tiles;
    if (a === undefined || c === undefined) throw new Error('no tile');
    expect(screen.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'a: DOWN, Failing',
      'b: UP, OK',
      'c: no data',
    ]);
    expect(tileLines(spec, a, null)).toEqual(['a', 'DOWN · 0', '■ Failing']);
    expect(tileLines(spec, c, null)).toEqual(['c', 'no data']);
    expect(table(v.stat.rows)).toEqual([
      ['0', 'failing', 'DOWN'],
      ['no data', '', 'no data'],
    ]);
    expect(table(v.stat.rows, true)).toEqual([
      ['0', 'failing', 'DOWN'],
      ['', '', 'no data'],
    ]);
    expect(inspected(tileTarget(a, spec, W))).toMatchObject({
      primary: 'DOWN · 0',
      aside: '· 0',
      primaryState: 'failing',
    });
    // Worst first: what the panel says of itself is its worst tile.
    expect(v.stat.facts.current).toEqual({ text: 'DOWN', series: 'a' });
  });

  it('a bar gauge and a bar chart', () => {
    const gauge = view(vis('bargauge'), [0, 1, NaN]);
    if (gauge.kind !== 'bargauge') throw new Error(gauge.kind);
    const g = fitBargauge(gauge.model, SIZE, measure);
    const chart = view(vis('barchart', { options: { valueLabels: true } }), [0, 1, NaN]);
    if (chart.kind !== 'category') throw new Error(chart.kind);
    const b = fitBarchart(chart.model, SIZE, measure);
    if (g.notice !== null || b.notice !== null) throw new Error('too small');
    const byName = <M extends Mark>(ms: readonly M[]) =>
      [...ms].sort((x, y) => (x.name < y.name ? -1 : 1));
    expect(byName(g.data.categories).map((r) => gaugeValueText(r, g.spec))).toEqual([
      'DOWN',
      'UP',
      'no data',
    ]);
    expect(byName(b.data.categories).map((r) => valueText(r, b.spec))).toEqual([
      'DOWN',
      'UP',
      'no data',
    ]);
    for (const fit of [g, b]) {
      const csv = panelCsv(fit.rows).split('\r\n');
      expect(csv[0]).toMatch(/,text$/);
      expect(csv.find((l) => l.startsWith('a,'))).toMatch(/^a,0,.*,DOWN$/);
      expect(csv.find((l) => l.startsWith('c,'))).toMatch(/^c,,.*,no data$/);
    }
    render(<BarList id="l" spec={g.spec} data={g.data} active={null} selected={new Set()} />);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toContain('a: DOWN, Failing');
    const row = g.data.categories.find((r) => r.name === 'a');
    render(
      <MarkTooltip
        mark={{ key: row?.key ?? '', index: 0, xCss: 0, yCss: 0 } as never}
        row={row}
        unit={g.spec.unit}
        ghost={false}
        {...(g.spec.fieldFormat?.[row?.key ?? ''] === undefined
          ? {}
          : { format: g.spec.fieldFormat[row?.key ?? ''] })}
      />,
    );
    expect(document.querySelector('[data-mark-tooltip] [data-value]')).toHaveTextContent(
      'DOWN · 0',
    );
    const clicked = barAction(
      { keys: [row?.key ?? ''], gesture: 'click', source: 'pointer' },
      {
        model: gauge.model,
        surface: 'board',
        filters: [],
        origin: { surface: 'board', panelId: 'p', title: 'T', query: null, unit: null },
        window: W,
      },
    );
    if (clicked.kind !== 'click') throw new Error(clicked.kind);
    expect(inspected(clicked.target).primary).toBe('DOWN · 0');
  });

  it('a pie: its slices, not its total', () => {
    const v = view(
      vis('pie', { fields: { defaults: { mappings: [on(4, { text: 'most' })] } } }),
      [4, 1],
    );
    if (v.kind !== 'pie') throw new Error(v.kind);
    const fit = fitPie(v.model, SIZE);
    expect(table(fit.rows)).toEqual([
      ['4', '', 'most'],
      ['1', '', ''],
    ]);
  });

  it('a target, a scale and its ticks stay numbers', () => {
    const v = frame(
      view(
        vis('bullet', {
          options: { sort: 'none', target: 1, min: 0, max: 1 },
          fields: { defaults: { mappings: UP_DOWN } },
        }),
        [0],
      ),
    );
    const spec = v.spec as Extract<VisSpec, { kind: 'bullet' }>;
    const [tile] = v.stat.all;
    if (tile === undefined) throw new Error('no tile');
    expect(tileLines(spec, tile, null)).toContain('target 1');
    expect(inspected(tileTarget(tile, spec, W)).facts).toEqual(
      expect.arrayContaining([
        { label: 'Target', value: '1' },
        { label: 'Scale', value: '0 – 1' },
      ]),
    );
    expect(v.stat.facts.current?.text).toBe('DOWN, target 1');
  });

  it('the change beside a text is what it was before', () => {
    const vs = vis('stat', { options: { baselineOffset: '1d' } });
    const v = frame(view(vs, [0], instant(rows(1))));
    const [tile] = v.stat.all;
    if (tile === undefined) throw new Error('no tile');
    expect(tile.baseline).toBe(1);
    expect(tileLines(v.spec as never, tile, null)).toEqual([
      'a',
      'DOWN · 0',
      '■ Failing',
      'was UP 1 d ago',
    ]);
    expect(v.stat.rows.rows[0]?.cells[v.stat.rows.columns.indexOf('delta')]).toBe('');
  });

  it('a line: every value but the axis and the colour', () => {
    const line = (fields?: Vis['fields']) =>
      view({ kind: 'line', ...(fields === undefined ? {} : { fields }) }, [0, 1]);
    const plain = line();
    const mapped = line({ defaults: { mappings: UP_DOWN } });
    if (plain.kind !== 'frame' || mapped.kind !== 'frame') throw new Error('no frame');
    const { fieldFormat, ...rest } = mapped.spec as Extract<VisSpec, { kind: 'line' }>;
    expect(rest).toEqual(plain.spec);
    expect(Object.values(fieldFormat ?? {})).toEqual(
      [0, 1].map(() => ({ unit: rest.unit, decimals: null, noValue: null, mappings: UP_DOWN })),
    );
  });
});

describe('states count', () => {
  it('without thresholds: the chip, the problems and the cap of 400', () => {
    // The 470th of 480 in the panel's order, which has no sort.
    const values = Array.from({ length: 480 }, (_, i) => (i === 469 ? 0 : i + 1));
    const v = frame(view(vis('stat', { options: { sort: 'none' } }), values));
    expect(v.data.kind === 'stats' && v.data.tiles.some((x) => x.state === 'failing')).toBe(true);
    expect(v.stat.coverage).toMatchObject({ total: 480, drawn: 400, worstState: 'failing' });
    expect(statIssues(v)).toBe('■ 1 failing');
    expect(panelHealth(v)).toBe('failing');
  });

  it('first under Worst first, equals by their names', () => {
    const v = view(vis('bargauge', { options: { sort: 'worst' } }), [5, 1, 0, 9, 0]);
    if (v.kind !== 'bargauge') throw new Error(v.kind);
    expect(v.model.all.map((r) => [r.name, r.state])).toEqual([
      ['c', 'failing'],
      ['e', 'failing'],
      ['b', 'ok'],
      ['d', null],
      ['a', null],
    ]);
  });

  it('on a tile of another unit it is a state, and the others say that they have none', () => {
    const v = frame(
      view(
        vis('gauge', {
          unit: { id: 'percent' },
          thresholds: above(80),
          fields: {
            overrides: [
              {
                match: { by: 'type', type: 'number' },
                set: { unit: { id: 'bytes' }, mappings: UP_DOWN },
              },
            ],
          },
        }),
        [0, 7],
      ),
    );
    const spec = v.spec as Extract<VisSpec, { kind: 'gauge' }>;
    expect(v.stat.all.map((x) => tileLines(spec, x, null).at(-1))).toEqual([
      '■ Failing',
      'No thresholds',
    ]);
    expect(table(v.stat.rows).map((r) => r[1])).toEqual(['failing', 'No thresholds']);
    expect(panelHealth(v)).toBe('failing');
  });

  it('a gauge has no series colour; a bar, a slice and a tile have', () => {
    const blue = [on(1, { colour: { role: 'series', index: 0 } })];
    const fields = { defaults: { mappings: blue } };
    const gauge = frame(view(vis('gauge', { fields, thresholds: above(80) }), [1, 2]));
    expect(gauge.stat.all[0]).toMatchObject({ state: 'ok' });
    expect(gauge.stat.all[0]).not.toHaveProperty('mapped');
    const bars = view(vis('barchart', { fields, thresholds: above(80) }), [1, 2]);
    if (bars.kind !== 'category') throw new Error(bars.kind);
    expect(bars.model.all.find((r) => r.name === 'a')).toMatchObject({
      state: null,
      colourIndex: 0,
    });
    // Over its threshold the state stays.
    const bad = view(vis('barchart', { fields, thresholds: above(1) }), [1, 2]);
    if (bad.kind !== 'category') throw new Error(bad.kind);
    expect(bad.model.all.map((r) => r.state)).toEqual(['failing', 'failing']);
  });

  it('a slice that is not OK never merges', () => {
    const v = view(
      vis('pie', { fields: { defaults: { mappings: [on(0.001, { colour: state('failing') })] } } }),
      [100, 0.001, 0.002],
    );
    if (v.kind !== 'pie') throw new Error(v.kind);
    expect(fitPie(v.model, SIZE).data.categories.map((c) => c.name)).toEqual([
      'a',
      'b',
      'other (1)',
    ]);
  });
});

describe("the panel's verdict", () => {
  const verdict = (values: readonly number[], v: Partial<Vis> = {}, kind: DataVisKind = 'stat') =>
    panelHealth(view(vis(kind, v), values));

  it('one tile: its state, by the mapping before the thresholds', () => {
    expect(verdict([0], { thresholds: above(80) })).toBe('failing');
    expect(verdict([0])).toBe('failing');
    expect(verdict([1])).toBe('ok');
    expect(verdict([0.5])).toBeNull();
    expect(verdict([0.5], { thresholds: above(80) })).toBe('ok');
    expect(verdict([NaN])).toBeNull();
    expect(verdict([NaN], { thresholds: above(80) })).toBe('unknown');
  });

  it('a grid is ok only when every tile with a value is', () => {
    expect(verdict([1, 0.5])).toBeNull();
    expect(verdict([1, 1])).toBe('ok');
    expect(verdict([1, NaN])).toBe('ok');
    expect(verdict([1, 0, 0.5])).toBe('failing');
  });

  it('a colour in place of an OK state leaves the grid without a chip, never OK and never Unknown', () => {
    const blue = (value: number) => on(value, { colour: { role: 'series', index: 0 } });
    const under = (...mappings: FieldMapping[]) => ({
      thresholds: above(80),
      fields: { defaults: { mappings } },
    });
    expect(verdict([1, 2], under(blue(1)))).toBeNull();
    expect(verdict([1, 3], under(blue(1), blue(3)))).toBeNull();
    expect(verdict([1], under(blue(1)))).toBeNull();
    expect(verdict([1, NaN], under(blue(1)))).toBeNull();
    // A problem is said, and so is a tile that is Unknown.
    expect(verdict([1, 90], under(blue(1)))).toBe('failing');
    const unknown = on(2, { colour: state('unknown') });
    expect(verdict([1, 2], under(blue(1), unknown))).toBe('unknown');
    expect(verdict([1, 2], { fields: { defaults: { mappings: [...UP_DOWN, unknown] } } })).toBe(
      'unknown',
    );
  });

  it('a grid without any value is never ok', () => {
    for (const kind of ['stat', 'gauge', 'bullet'] as const) {
      expect(verdict([NaN, NaN], {}, kind), kind).toBeNull();
      expect(verdict([NaN, NaN], { thresholds: above(80) }, kind), kind).toBe('unknown');
      expect(verdict([NaN, NaN], { thresholds: above(80), fields: {} }, kind), kind).toBe(
        'unknown',
      );
    }
  });

  it('with thresholds alone, as before', () => {
    const only = { thresholds: above(80), fields: {} };
    expect(verdict([1, 2], only)).toBe('ok');
    expect(verdict([1, NaN], only)).toBe('ok');
    expect(verdict([1, 90], only)).toBe('failing');
    expect(verdict([1, 2], { fields: {} })).toBeNull();
  });
});

describe('no side effects', () => {
  it('a line of a rated and an unrated query keeps its sides, axes and units with mappings alone', () => {
    const result = instant(rows(0, 1));
    const sources = {
      all: { ref: 'A' as const, rateApplied: false },
      byKey: new Map([[fkey(2), { ref: 'B' as const, rateApplied: true }]]),
    };
    const at = (fields?: Vis['fields']) => {
      const v = panelView(
        {
          ...RUN,
          outcome: {
            key: ['p'],
            planned: { ...R_A.planned, rateApplied: false },
            result,
            sources,
          },
        },
        { kind: 'line', unit: { id: 'bytes' }, ...(fields === undefined ? {} : { fields }) },
        'T',
      );
      if (v.kind !== 'frame' || v.spec.kind !== 'line') throw new Error(v.kind);
      return v;
    };
    const plain = at();
    const mapped = at({ defaults: { mappings: UP_DOWN } });
    expect({ ...mapped.spec, fieldFormat: undefined }).toEqual(plain.spec);
    expect(mapped).not.toHaveProperty('unitsNote');
    // With decimals the second axis comes, as it did.
    expect(at({ defaults: { decimals: 1 } }).spec).toMatchObject({ axes: [{ side: 'right' }] });
  });

  // Eight labels whose usual colours clash: the colours are settled among them (ADR-0095).
  const BLUE = [on(7, { colour: { role: 'series', index: 0 } })];
  const fills = (kind: 'stat' | 'bargauge', values: readonly number[]) => {
    const v = view(vis(kind, { fields: { defaults: { mappings: BLUE } } }), values);
    if (v.kind === 'bargauge')
      return Object.fromEntries(v.model.all.map((r) => [r.name, seriesColourIndex(r)]));
    const f = frame(v);
    const byKey = drawnColours(f.spec, f.data) ?? {};
    return Object.fromEntries(f.stat.all.map((x) => [x.name, byKey[x.key]]));
  };

  it.each(['stat', 'bargauge'] as const)(
    '%s: a value that comes to a mapped colour moves no other’s',
    (kind) => {
      const before = fills(kind, [1, 2, 3, 4, 5, 6]);
      for (let i = 0; i < 6; i++) {
        const values = [1, 2, 3, 4, 5, 6].map((x, k) => (k === i ? 7 : x));
        const name = String.fromCharCode(97 + i);
        expect(fills(kind, values), name).toEqual({ ...before, [name]: 0 });
      }
    },
  );
});
