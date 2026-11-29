/** unit:panel-legend (#295): a panel's stored legend with the list defaults. */
import { describe, expect, it } from 'vitest';
import { panelLegend } from './legend';

describe('unit:panel-legend', () => {
  it('no legend is the table', () => {
    expect(panelLegend({ kind: 'line' })).toEqual({ mode: 'table' });
    expect(panelLegend({ kind: 'line', legend: { mode: 'table' } })).toEqual({ mode: 'table' });
    expect(panelLegend({ kind: 'line', legend: { mode: 'hidden' } })).toEqual({ mode: 'hidden' });
  });

  it('a list defaults to the bottom with the last value', () => {
    expect(panelLegend({ kind: 'line', legend: { mode: 'list' } })).toEqual({
      mode: 'list',
      placement: 'bottom',
      value: 'last',
    });
    expect(
      panelLegend({ kind: 'bars', legend: { mode: 'list', placement: 'right', value: 'none' } }),
    ).toEqual({ mode: 'list', placement: 'right', value: 'none' });
  });
});
