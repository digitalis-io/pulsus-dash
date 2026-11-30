import { describe, expect, it } from 'vitest';
import type { FrameSummary, HoverEvent, HoverRow, VisSpec } from '../engine/api';
import { stackedTotal } from './ChartTooltip';
import { crosshairText, rowValueText, sortedRows, summaryLabel } from './chartText';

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
