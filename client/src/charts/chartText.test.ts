import { describe, expect, it } from 'vitest';
import type { FrameSummary, HoverEvent, HoverRow, VisSpec } from '../engine/api';
import { stackedTotal } from './ChartTooltip';
import { crosshairText, emphasisKey, rowValueText, sortedRows, summaryLabel } from './chartText';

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
    // Sorted by value: b (3) first.
    expect(emphasisKey(at('keyboard'), 0)).toBe('b');
    expect(emphasisKey(at('keyboard'), 1)).toBe('a');
    expect(emphasisKey(at('keyboard'), 5)).toBeNull();
    expect(emphasisKey(null, 0)).toBeNull();
  });
});
