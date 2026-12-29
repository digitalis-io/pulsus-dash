/** unit:spec-series (ADR-0095): what a time chart's spec says of its single series, apart from the rest. */
import { describe, expect, it } from 'vitest';
import type { VisSpec } from './api';
import { sameButColours, sameButSeries } from './specSeries';

const LINE = { kind: 'line', title: 'T', unit: { kind: 'none' } } as const;
const BARS: VisSpec = {
  kind: 'bars',
  title: 'T',
  unit: { kind: 'none' },
  stacking: 'normal',
  categoryLabel: 'level',
  categoryOrder: ['info'],
};

describe('unit:spec-series', () => {
  it('colours alone: none, one more, and a series with nothing else of its own', () => {
    const one: VisSpec = { ...LINE, seriesStyle: { a: { colour: 1 } } };
    expect(sameButColours(LINE, one)).toBe(true);
    expect(sameButColours(one, { ...LINE, seriesStyle: { b: { colour: 2 } } })).toBe(true);
    expect(sameButColours(BARS, { ...BARS, colours: { a: 3 } })).toBe(true);
    // An axis, another format, another order and another kind are more than that.
    const right: VisSpec = { ...LINE, seriesStyle: { a: { axis: 'right', colour: 1 } } };
    expect(sameButColours(one, right)).toBe(false);
    expect(sameButColours(right, { ...LINE, seriesStyle: { a: { axis: 'right' } } })).toBe(true);
    expect(sameButColours(BARS, { ...BARS, categoryOrder: ['warn'] })).toBe(false);
    expect(sameButColours(LINE, { ...LINE, title: 'U' })).toBe(false);
    expect(sameButColours(LINE, BARS)).toBe(false);
  });

  it('of single series: the colours, axes, styles, names and formats by key, and the bars’ order', () => {
    const more: VisSpec = {
      ...LINE,
      seriesStyle: { a: { axis: 'right', colour: 1 } },
      laneNames: { a: 'A' },
      fieldFormat: {},
    };
    expect(sameButSeries(LINE, more)).toBe(true);
    expect(sameButSeries(BARS, { ...BARS, colours: { a: 3 }, categoryOrder: ['warn'] })).toBe(true);
    expect(sameButSeries(more, { ...more, area: true })).toBe(false);
    expect(sameButSeries(LINE, BARS)).toBe(false);
  });
});
