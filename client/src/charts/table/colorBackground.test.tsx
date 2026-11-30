/**
 * `unit:table-color-background` (T22-025, Table 5-7; VIZ-040): a `colorBackground` cell fills
 * with its threshold state colour (basic) or the threshold ramp up to its state (gradient), keeps
 * the state glyph with the text in the text colour, and with `row` colours the whole row by its
 * state. Without thresholds nothing is coloured.
 */
import { render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { VisOptions } from '../../api/types';
import { instant } from '../../dev/categorySynth';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import type { Thresholds } from '../../vis/thresholds';
import { cellContent } from '../../vis/table/cells';
import {
  cellText,
  DEFAULT_TABLE_OPTIONS,
  fieldOf,
  tableModel,
  type TableModel,
} from '../../vis/table/model';
import { tableState } from '../../vis/table/tableState';
import { TablePanel } from './TablePanel';

const TH: Thresholds = {
  direction: 'above',
  steps: [
    { value: 50, state: 'watch', label: '' },
    { value: 90, state: 'failing', label: '' },
  ],
};

/** Hosts h-0 (10, ok), h-1 (60, watch) and h-2 (95, failing). */
function model(thresholds: Thresholds | null = TH): TableModel {
  const r = instant(
    [10, 60, 95].map((value, i) => ({ labels: { host: `h-${String(i)}` }, value })),
  );
  return tableModel([{ ref: 'A', legendFormat: null, result: r }], null, DEFAULT_TABLE_OPTIONS, {
    unit: { kind: 'none' },
    thresholds,
    legendFormat: null,
  });
}

let restore: () => void = () => undefined;
beforeEach(() => {
  installResizeObserver();
  const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement): number {
      return this.getAttribute('role') === 'grid' ? 280 : 0;
    },
  });
  restore = () => {
    if (d === undefined) Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
    else Object.defineProperty(HTMLElement.prototype, 'clientHeight', d);
  };
});
afterEach(() => {
  restore();
});

function Grid({ m, options }: { m: TableModel; options: VisOptions }) {
  const [state, setState] = useState(() => tableState(options, m.fields));
  return (
    <TablePanel
      model={m}
      state={state}
      onState={setState}
      title="Hosts"
      panelId="p-1"
      timeZone="UTC"
      selection={null}
    />
  );
}

/** The cells of the row whose host is `host`. */
function rowCells(host: string): HTMLElement[] {
  const grid = screen.getByRole('grid', { name: 'Hosts' });
  const row = within(grid)
    .getAllByRole('row')
    .find((r) => within(r).queryByText(host) !== null);
  if (row === undefined) throw new Error(`no row ${host}`);
  return within(row).getAllByRole('gridcell');
}

const CTX = { timeZone: 'UTC', window: null };

describe('unit:table-color-background', () => {
  it('basic: the cell carries its state tint and keeps the glyph', () => {
    const m = model();
    const f = fieldOf(m, 'Value');
    if (f === undefined) throw new Error('no Value field');
    const at = (host: string): number =>
      m.keys.findIndex((_, r) => cellText(m, 'host', r) === host);
    const c = cellContent(m, f, at('h-2'), { type: 'colorBackground' }, 'auto', CTX);
    expect(c).toMatchObject({
      kind: 'text',
      state: 'failing',
      tint: { state: 'failing', mode: 'basic' },
    });
    const g = cellContent(
      m,
      f,
      at('h-1'),
      { type: 'colorBackground', mode: 'gradient' },
      'auto',
      CTX,
    );
    expect(g).toMatchObject({ tint: { state: 'watch', mode: 'gradient' } });
    const plain = cellContent(m, f, at('h-1'), null, 'auto', CTX);
    expect(plain).toMatchObject({ tint: null });
  });

  it('draws each value cell in its state colour, the other columns plain', () => {
    render(
      <Grid
        m={model()}
        options={{
          columns: [{ field: 'host' }, { field: 'Value', cell: { type: 'colorBackground' } }],
        }}
      />,
    );
    const [host, value] = rowCells('h-2');
    expect(value).toHaveAttribute('data-tint', 'failing');
    expect(value).toHaveAttribute('data-tint-mode', 'basic');
    expect(host).not.toHaveAttribute('data-tint');
    // The glyph is kept beside the value; the text stays in the text colour (no state text class).
    expect(value?.textContent).toContain('■');
    expect(rowCells('h-0')[1]).toHaveAttribute('data-tint', 'ok');
    expect(rowCells('h-1')[1]).toHaveAttribute('data-tint', 'watch');
  });

  it('gradient: the ramp up to the value', () => {
    render(
      <Grid
        m={model()}
        options={{
          columns: [
            { field: 'host' },
            { field: 'Value', cell: { type: 'colorBackground', mode: 'gradient' } },
          ],
        }}
      />,
    );
    expect(rowCells('h-2')[1]).toHaveAttribute('data-tint-mode', 'gradient');
    expect(rowCells('h-2')[1]).toHaveAttribute('data-tint', 'failing');
  });

  it('row: every cell of the row takes the state of the row cell', () => {
    render(
      <Grid
        m={model()}
        options={{
          columns: [
            { field: 'host' },
            { field: 'Value', cell: { type: 'colorBackground', row: true } },
          ],
        }}
      />,
    );
    for (const c of rowCells('h-2')) expect(c).toHaveAttribute('data-tint', 'failing');
    for (const c of rowCells('h-1')) expect(c).toHaveAttribute('data-tint', 'watch');
  });

  it('without thresholds nothing is coloured', () => {
    render(
      <Grid
        m={model(null)}
        options={{
          columns: [
            { field: 'host' },
            { field: 'Value', cell: { type: 'colorBackground', row: true } },
          ],
        }}
      />,
    );
    for (const c of rowCells('h-2')) expect(c).not.toHaveAttribute('data-tint');
  });
});
