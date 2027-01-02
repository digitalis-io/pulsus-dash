import { describe, expect, it } from 'vitest';
import type {
  FieldFormat,
  FieldFormats,
  FrameSummary,
  HoverEvent,
  HoverRow,
  TimeHoverEvent,
  Unit,
  VisSpec,
} from '../engine/api';
import { stackedTotal } from './ChartTooltip';
import {
  barSpanOf,
  spanText,
  crosshairText,
  emphasisKey,
  nearestLanes,
  rowWindow,
  tooltipGrid,
  rowValueText,
  singleRow,
  sortedRows,
  summaryLabel,
} from './chartText';

const FROM = Date.UTC(2026, 10, 19, 12);
const SUMMARY: FrameSummary = {
  kind: 'line',
  seriesTotal: 1,
  seriesShown: 1,
  fromMs: FROM,
  toMs: FROM + 3_600_000,
  min: 1,
  max: 2,
  last: 2,
  plot: { x: 0, y: 0, width: 100, height: 100 },
  valueAxis: { min: 0, max: 2, manual: false },
  thresholdLabels: [],
  eventLabels: [],
  geo: null,
};

describe('summaryLabel thresholds (#64 Part B §3.9.1)', () => {
  it('summary lists every threshold', () => {
    const spec: VisSpec = {
      kind: 'line',
      title: 'T',
      unit: { kind: 'none' },
      thresholds: [
        { value: 2, state: 'degraded', label: 'SLO' },
        { value: 1, state: 'watch', label: '≥ 1' },
      ],
    };
    expect(summaryLabel(spec, SUMMARY, 'Europe/London')).toMatch(
      / Thresholds: Degraded SLO; Watch ≥ 1\.$/,
    );
  });

  it('no thresholds: no list', () => {
    const spec: VisSpec = { kind: 'line', title: 'T', unit: { kind: 'none' } };
    expect(summaryLabel(spec, SUMMARY, 'Europe/London')).not.toContain('Thresholds');
  });
});

// T27-002 (#407): a line that draws a missing value as 0 reads "no value" (its raw value is NaN).
describe('no value (nulls zero)', () => {
  const row = (name: string, value: number): HoverRow => ({
    key: name,
    name,
    colourIndex: 0,
    value,
    drawn: Number.isNaN(value) ? 0 : value,
  });
  const spec: VisSpec = { kind: 'line', title: 'T', unit: { kind: 'none' } };

  it('a NaN row reads no value, and sorts after every value', () => {
    expect(rowValueText(NaN, { kind: 'none' })).toBe('no value');
    expect(rowValueText(2, { kind: 'none' })).toBe('2');
    expect(sortedRows([row('a', NaN), row('b', 1), row('c', 3)]).map((r) => r.name)).toEqual([
      'c',
      'b',
      'a',
    ]);
  });

  it('the crosshair text and the stacked total skip the missing value', () => {
    const h: HoverEvent = {
      source: 'keyboard',
      tMs: FROM,
      xCss: 0,
      yCss: 0,
      rows: [row('a', NaN)],
    };
    expect(crosshairText(spec, h, 'Europe/London')).toContain('no value');
    expect(stackedTotal([row('a', NaN), row('b', 2)])).toBe(2);
  });
});

describe('emphasisKey (#535)', () => {
  const rows: HoverRow[] = [
    { key: 'a', name: 'a', colourIndex: 0, value: 1 },
    { key: 'b', name: 'b', colourIndex: 1, value: 3 },
  ];
  const at = (source: 'pointer' | 'keyboard', lane?: string): HoverEvent => ({
    source,
    tMs: FROM,
    xCss: 10,
    yCss: 10,
    rows,
    ...(lane === undefined ? {} : { lane }),
  });

  it("the pointer's line, the keyboard's selected row of the sorted rows, else none", () => {
    expect(emphasisKey(at('pointer', 'a'), 0)).toBe('a');
    expect(emphasisKey(at('pointer'), 0)).toBeNull();
    // In Single also the nearest, which the card is about.
    const near = { ...at('pointer'), nearest: 'b' } as TimeHoverEvent;
    expect(emphasisKey(near, 0)).toBeNull();
    expect(emphasisKey(near, 0, 'desc', 'single')).toBe('b');
    expect(emphasisKey({ ...near, lane: 'a' }, 0, 'desc', 'single')).toBe('a');
    // Sorted by value: b (3) first.
    expect(emphasisKey(at('keyboard'), 0)).toBe('b');
    expect(emphasisKey(at('keyboard'), 1)).toBe('a');
    expect(emphasisKey(at('keyboard'), 5)).toBeNull();
    expect(emphasisKey(null, 0)).toBeNull();
  });
});

// unit:tooltip-options (#583, T27-016): one sort order for the card, the keyboard rows, the value
// text and the 3D near lanes; the single row.
describe('unit:tooltip-options chartText', () => {
  const row = (key: string, value: number): HoverRow => ({
    key,
    name: key,
    colourIndex: 0,
    value,
  });
  /** Draw order a = 10, b = 30, c = 20, d = NaN. */
  const R: HoverRow[] = [row('a', 10), row('b', 30), row('c', 20), row('d', NaN)];
  const keys = (rows: readonly HoverRow[]): string[] => rows.map((r) => r.key);
  const at = (o: Partial<TimeHoverEvent>): TimeHoverEvent => ({
    source: 'pointer',
    tMs: FROM,
    xCss: 10,
    yCss: 10,
    rows: R,
    ...o,
  });

  it('sortedRows orders by the tooltip sort', () => {
    expect(keys(sortedRows(R))).toEqual(['b', 'c', 'a', 'd']);
    expect(keys(sortedRows(R, 'desc'))).toEqual(['b', 'c', 'a', 'd']);
    expect(keys(sortedRows(R, 'asc'))).toEqual(['a', 'c', 'b', 'd']);
    expect(keys(sortedRows(R, 'none'))).toEqual(['a', 'b', 'c', 'd']);
  });

  it('ties sort by name in both directions', () => {
    const tie = [row('y', 5), row('x', 5)];
    expect(keys(sortedRows(tie, 'asc'))).toEqual(['x', 'y']);
    expect(keys(sortedRows(tie, 'desc'))).toEqual(['x', 'y']);
  });

  it('columns as tall as the room beside the plot, and as many as the page has room for', () => {
    const grid = (n: number, w: number, h: number) => {
      const g = tooltipGrid(n, w, h);
      return [g.columns, g.rows];
    };
    expect([1, 20, 21, 61, 500].map((n) => grid(n, 1600, 900))).toEqual([
      [1, 20],
      [1, 20],
      [2, 20],
      [4, 20],
      [4, 20],
    ]);
    // 350 px over the plot: 11 rows.
    expect(grid(11, 1600, 350)).toEqual([1, 11]);
    expect(grid(20, 1600, 350)).toEqual([2, 11]);
    expect(grid(500, 1600, 350)).toEqual([4, 11]);
    expect(grid(500, 1600, 0)).toEqual([4, 8]);
    expect([1152, 1151, 592, 591, 100].map((w) => grid(500, w, 900)[0])).toEqual([4, 3, 2, 1, 1]);
  });

  it('the list starts with the first row; the keyboard keeps its row in the middle', () => {
    expect(rowWindow(12, 20, null)).toEqual([0, 12]);
    expect(rowWindow(500, 60, null)).toEqual([0, 60]);
    expect(rowWindow(500, 60, 0)).toEqual([0, 60]);
    expect(rowWindow(500, 60, 100)).toEqual([70, 130]);
    expect(rowWindow(500, 60, 499)).toEqual([440, 500]);
  });

  it('singleRow picks lane, then nearest, then none', () => {
    const desc = sortedRows(R, 'desc');
    expect(singleRow(at({ lane: 'c', nearest: 'b' }), desc, 0)?.key).toBe('c');
    expect(singleRow(at({ nearest: 'b' }), desc, 0)?.key).toBe('b');
    expect(singleRow(at({ source: 'keyboard' }), sortedRows(R, 'asc'), 1)?.key).toBe('c');
    expect(singleRow(at({}), desc, 0)).toBeNull();
  });

  it("crosshairText and emphasisKey follow the spec's sort", () => {
    const spec: VisSpec = {
      kind: 'line',
      title: 'T',
      unit: { kind: 'none' },
      tooltip: { mode: 'all', sort: 'asc' },
    };
    const h = at({ source: 'keyboard' });
    const text = crosshairText(spec, h, 'UTC', 0);
    expect(text).toContain(': a 10');
    expect(text).toContain('1 of 4');
    expect(emphasisKey(h, 0, 'asc')).toBe('a');
    expect(emphasisKey(h, 0)).toBe('b');
  });

  it('nearestLanes orders near lanes by sort', () => {
    const live = R.slice(0, 3);
    expect(keys(nearestLanes(live, 'b')?.near ?? [])).toEqual(['c', 'a']);
    expect(keys(nearestLanes(live, 'b', 'desc')?.near ?? [])).toEqual(['c', 'a']);
    expect(keys(nearestLanes(live, 'b', 'asc')?.near ?? [])).toEqual(['a', 'c']);
    expect(keys(nearestLanes(live, 'b', 'none')?.near ?? [])).toEqual(['a', 'c']);
  });
});

// #849: a bar over time names the step it covers: a count's time is its start, any other value's its end.
describe('the time of a bar', () => {
  const H = 3_600_000;
  const T = Date.UTC(2026, 0, 5, 12);
  const bars: VisSpec = {
    kind: 'bars',
    title: 'T',
    unit: { kind: 'none' },
    stacking: 'normal',
    categoryLabel: '',
    categoryOrder: [],
    stepMs: 2 * H,
  };
  const at = (tMs: number): HoverEvent => ({
    source: 'keyboard',
    tMs,
    xCss: 0,
    yCss: 0,
    rows: [{ key: 'a', name: 'a', colourIndex: 0, value: 3 }],
  });
  it('is its span, in the crosshair text too', () => {
    expect(barSpanOf(bars, T)).toEqual({ fromMs: T - 2 * H, toMs: T });
    expect(barSpanOf({ ...bars, counts: true }, T)).toEqual({ fromMs: T, toMs: T + 2 * H });
    // The highest of several steps is one of them.
    const drawn = {
      binned: { steps: 3, by: 'highest' },
      toMs: T,
      ts: new Float64Array([T]),
    } as const;
    expect(barSpanOf(bars, T, drawn)?.fromMs).toBe(T - 2 * H);
    expect(barSpanOf({ kind: 'line', title: 'T', unit: { kind: 'none' } }, T)).toBeNull();
    expect(crosshairText(bars, at(T), 'UTC')).toContain('10:00:00 – 12:00:00');
    expect(crosshairText({ ...bars, counts: true }, at(T), 'UTC')).toContain('12:00:00 – 14:00:00');
  });
  it('a sum of merged steps covers those it has (#854)', () => {
    const counts: VisSpec = { ...bars, counts: true };
    // Groups of three steps of 2 h begin at 6, 12 and 18 h; the data ends at 22 h.
    const ts = Float64Array.from([-2, -1, 0, 1, 2, 3, 4], (k) => T + k * 2 * H);
    const drawn = { binned: { steps: 3, by: 'sum' }, toMs: T + 24 * H, ts } as const;
    const end = (tMs: number, d: Parameters<typeof barSpanOf>[2] = drawn) =>
      ((barSpanOf(counts, tMs, d)?.toMs ?? NaN) - T) / H;
    expect(end(T)).toBe(6);
    // Its first step is not in the window: from the next one to the end of the group.
    expect(end(T - 4 * H)).toBe(0);
    // The newest: as far as there is data, or the window.
    expect(end(T + 6 * H)).toBe(10);
    expect(end(T, { ...drawn, toMs: T + 3 * H })).toBe(4);
    expect(end(T, { ...drawn, ts: new Float64Array(0) })).toBe(2);
  });
  it('a bar over the hour when the clock goes back names both zones (#854)', () => {
    const back = Date.UTC(2026, 9, 25, 1);
    expect(spanText({ fromMs: back - H, toMs: back }, 'Europe/London')).toBe(
      '01:00:00 BST – 01:00:00 GMT',
    );
    expect(spanText({ fromMs: back - 3 * H, toMs: back + H }, 'Europe/London')).toBe(
      '24 Oct 2026, 23:00:00 BST – 25 Oct 2026, 02:00:00 GMT',
    );
    expect(spanText({ fromMs: back, toMs: back + H }, 'Europe/London')).toBe('01:00:00 – 02:00:00');
  });
  it('a heatmap’s column has the span that the hover gives (#857)', () => {
    const heat: VisSpec = { kind: 'heatmap', title: 'T', unit: { kind: 'none' }, countUnit: { kind: 'none' } }; // prettier-ignore
    expect(crosshairText(heat, { ...at(T), toMs: T + H } as HoverEvent, 'UTC')).toContain(
      '12:00:00 – 13:00:00',
    );
  });
  it('has both days when they differ', () => {
    expect(spanText({ fromMs: T - 13 * H, toMs: T }, 'UTC')).toBe(
      '4 Jan 2026, 23:00:00 – 5 Jan 2026, 12:00:00',
    );
  });
});

// Code review C1 of #565, 3: the label of tiles says their values as the tiles do.
describe('summaryLabel of tiles with formats of their own', () => {
  const S = { kind: 'time', base: 's' } as const;
  const f = (decimals: number, unit: Unit = S): FieldFormat => ({ unit, decimals, noValue: null });
  const label = (
    fieldFormat: FieldFormats | undefined,
    n: number,
    kind: 'gauge' | 'stat',
  ): string => {
    const more = fieldFormat === undefined ? {} : { fieldFormat };
    const spec: VisSpec =
      kind === 'stat'
        ? { kind, title: 'T', unit: S, ...more }
        : {
            kind,
            title: 'T',
            unit: S,
            scale: { min: 0, max: 2 },
            ranges: [],
            bands: true,
            ...more,
          };
    const v = 1.23456;
    return summaryLabel(
      spec,
      { ...SUMMARY, kind, seriesTotal: n, seriesShown: n, min: v, max: v, last: v },
      'Europe/London',
    );
  };

  it.each(['gauge', 'stat'] as const)('%s', (kind) => {
    expect(label({ a: f(3) }, 1, kind)).toContain('Min 1.235 s, max 1.235 s, last 1.235 s.');
    expect(label({ a: f(3), b: f(3) }, 2, kind)).toContain('Min 1.235 s');
    // One unit in several decimals, or a no-value text alone: three digits, as without settings.
    const plain = 'Min 1.23 s, max 1.23 s, last 1.23 s.';
    expect(label({ a: f(3), b: f(1) }, 2, kind)).toContain(plain);
    expect(label({ a: f(3) }, 2, kind)).toContain(plain);
    expect(label({ a: { unit: S, decimals: null, noValue: '-' } }, 2, kind)).toContain(plain);
    // Every tile in one unit that is not the panel's, and tiles of two units.
    const b = { kind: 'bytes' } as const;
    expect(label({ a: f(3, b), b: f(1, b) }, 2, kind)).toContain('Min 1.23 B');
    expect(label({ a: f(3, b) }, 2, kind)).not.toContain('Min');
    expect(label({ a: f(3, b), b: f(3) }, 2, kind)).not.toContain('Min');
    expect(label({ a: f(3, { kind: 'bytes' }) }, 1, kind)).toContain('Min 1.235 B');
    expect(label(undefined, 2, kind)).toContain('Min 1.23 s, max 1.23 s, last 1.23 s.');
  });
});
