/**
 * unit:panel-legend (#295, #888): a panel's stored legend with its defaults, and where it stands: beside the chart
 * or below it, by the box and the number of columns alone.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../api/types';
import { belowBy, legendLayout, panelLegend, type LegendColumn, type PanelLegend } from './legend';

type Legend = NonNullable<DataPanelSpec['vis']['legend']>;
const of = (legend?: Legend): PanelLegend =>
  panelLegend({ kind: 'line', ...(legend === undefined ? {} : { legend }) });

describe('unit:panel-legend', () => {
  it('no legend is the table below the chart, in the order of the answer', () => {
    const table = {
      mode: 'table',
      placement: 'bottom',
      columns: ['mean', 'max', 'last'],
      sort: null,
    };
    expect(of()).toEqual(table);
    expect(of({ mode: 'table' })).toBe(of());
    expect(of({ mode: 'hidden' })).toEqual({ mode: 'hidden' });
  });

  it('a list defaults to the bottom with the last value', () => {
    expect(of({ mode: 'list' })).toEqual({
      mode: 'list',
      placement: 'bottom',
      value: 'last',
      sort: null,
    });
    expect(
      panelLegend({ kind: 'bars', legend: { mode: 'list', placement: 'right', value: 'none' } }),
    ).toEqual({ mode: 'list', placement: 'right', value: 'none', sort: null });
  });

  it('columns stand in one order, whatever the board says, and a sort may be of none of them', () => {
    expect(
      of({
        mode: 'table',
        placement: 'right',
        columns: ['last', 'min'],
        sort: { by: 'max', order: 'desc' },
      }),
    ).toEqual({
      mode: 'table',
      placement: 'right',
      columns: ['min', 'last'],
      sort: { column: 'max', direction: 'descending' },
    });
    expect(of({ mode: 'list', sort: { by: 'series', order: 'asc' } })).toMatchObject({
      sort: { column: 'series', direction: 'ascending' },
    });
  });
});

describe('unit:legend-layout', () => {
  const ALL: LegendColumn[] = ['min', 'mean', 'max', 'last'];
  const table = (n: number): PanelLegend =>
    of({ mode: 'table', placement: 'right', columns: ALL.slice(0, n) });
  const at = (legend: PanelLegend, width: number | null, height: number | null = 400) =>
    legendLayout({ width, height }, legend);
  const TABLE = { place: 'below', compact: false };
  const CHIPS = { place: 'below', compact: true };
  /** What a name's text has of a table `width` px wide: less the columns, a scrollbar, the padding and the swatch. */
  const nameText = (width: number, n: number): number => width - 96 * n - 12 - 8 - 12 - 8 - 8;

  it.each([
    // Half a board at 1440 px and at 1920 px.
    [564, 1, 264],
    [804, 1, 289],
    [804, 2, 360],
    [804, 3, 456],
    // The limits, for each number of columns.
    [552, 1, 264],
    [648, 2, 360],
    [793, 3, 456],
    [965, 4, 552],
    // A wide panel and a full screen: a share of the width, and never more than the names need.
    [1200, 1, 424],
    [1900, 4, 684],
  ])('%i px with %i columns: beside, %i px', (w, n, width) => {
    expect(at(table(n), w)).toEqual({ place: 'beside', width });
    expect(nameText(width, n)).toBeGreaterThanOrEqual(120);
    expect(w - 8 - width).toBeGreaterThanOrEqual(280);
  });

  it.each([
    [551, 1],
    [647, 2],
    [792, 3],
    [964, 4],
    [564, 2],
    [804, 4],
    // A third of a board, and a phone.
    [368, 1],
    [340, 1],
  ])('%i px with %i columns: below', (w, n) => {
    expect(at(table(n), w)).toEqual(TABLE);
    expect(at(table(n), w, 239)).toEqual(CHIPS);
  });

  it('a low panel: beside from 128 px, where the table below needs 240', () => {
    expect(at(table(1), 564, 128)).toEqual({ place: 'beside', width: 264 });
    expect(at(table(1), 564, 127)).toEqual(CHIPS);
    const below = of();
    expect(at(below, 1900, 240)).toEqual(TABLE);
    expect(at(below, 1900, 239)).toEqual(CHIPS);
  });

  it('a list on the right has a fixed third, from 360 px', () => {
    const list = of({ mode: 'list', placement: 'right' });
    expect(at(list, 359)).toEqual(TABLE);
    expect(at(list, 360)).toEqual({ place: 'beside', width: 118 });
    expect(at(list, 564, 60)).toEqual({ place: 'beside', width: 186 });
    expect(at(of({ mode: 'list' }), 900)).toEqual(TABLE);
  });

  it('why it is below on the board: the width first, then a panel of three rows', () => {
    expect(belowBy(551, 3, table(1))).toBe('width');
    expect(belowBy(552, 3, table(1))).toBe('height');
    expect(belowBy(552, 4, table(1))).toBeNull();
    // A list has no least height, and what stands at the bottom needs no reason.
    expect(belowBy(360, 3, of({ mode: 'list', placement: 'right' }))).toBeNull();
    expect(belowBy(359, 8, of({ mode: 'list', placement: 'right' }))).toBe('width');
    expect(belowBy(300, 3, of())).toBeNull();
    expect(belowBy(null, 3, table(1))).toBeNull();
  });

  it('on a phone always below', () => {
    const list = of({ mode: 'list', placement: 'right' });
    expect(legendLayout({ width: 390, height: 300, phone: true }, list)).toEqual(TABLE);
    expect(legendLayout({ width: 900, height: 300, phone: true }, table(1))).toEqual(TABLE);
  });

  it('not measured, or no legend: below', () => {
    expect(at(table(1), null, null)).toEqual(TABLE);
    expect(at(table(1), null)).toEqual(TABLE);
    expect(at(table(1), 900, null)).toEqual(TABLE);
    expect(at(of({ mode: 'list', placement: 'right' }), null, null)).toEqual(TABLE);
    expect(at(of({ mode: 'hidden' }), 900)).toEqual(TABLE);
  });
});
