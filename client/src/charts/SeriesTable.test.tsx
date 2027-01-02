import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { SeriesRow } from '../explore/seriesRows';
import { InspectorApiContext, SelectionContext, type InspectorHostApi } from '../inspector/host';
import type { Selection } from '../inspector/types';
import { TABLE_ROWS } from '../explore/seriesRows';
import type { AxisSpec, LineStyle, SeriesStyle, VisSpec } from '../engine/api';
import { swatchShapes } from '../vis/style';
import { SeriesTable, type SeriesTableProps } from './SeriesTable';

const row = (i: number): SeriesRow => ({
  key: String(i).padStart(16, '0'),
  name: `up{job="${String(i)}"}`,
  colourIndex: i % 8,
  last: i,
  max: i * 10,
  mean: i * 5,
  min: -i,
});
const ROWS = [row(0), row(1), row(2)];
const caption = 'Series. Choose a series to show it alone; choose it again to show all.';

function props(o: Partial<SeriesTableProps> = {}): SeriesTableProps {
  return {
    rows: ROWS,
    total: ROWS.length,
    sort: null,
    onSort: vi.fn(),
    isolatedKey: null,
    onIsolate: vi.fn(),
    swatches: true,
    unit: { kind: 'none' },
    caption,
    columns: ['last', 'max'],
    maxRows: TABLE_ROWS,
    ...o,
  };
}

describe('SeriesTable', () => {
  it('shows the hovered values under a Value at header while hovering', () => {
    const k = (i: number): string => ROWS[i]?.key ?? '';
    const hovered = {
      label: 'Value at 10:40',
      time: '10:40',
      values: new Map([
        [k(0), 7],
        [k(2), 9],
      ]),
    };
    const { rerender } = render(<SeriesTable {...props({ hovered })} />);
    const table = screen.getByRole('table', { name: caption });
    expect(within(table).getByRole('button', { name: 'Value at 10:40' })).toBeInTheDocument();
    const lastCol = (): string[] =>
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((r) => r.querySelectorAll('td')[1]?.textContent ?? '');
    expect(lastCol()).toEqual(['7', '—', '9']);
    rerender(<SeriesTable {...props({ hovered: null })} />);
    expect(within(table).getByRole('button', { name: 'Last' })).toBeInTheDocument();
    expect(lastCol()).toEqual(['0', '1', '2']);
    cleanup();
  });

  it('a long name is one text for a screen reader, its first label with its end apart for the eye', () => {
    const pod = 'payments-checkout-service-7d9f8b6c5-x2k90';
    const rows = [
      { ...row(0), short: `pod: ${pod}, container: web, id: /a…b, node: n1`, brief: 'x2k90, web' },
      { ...row(1), short: 'pod: a, container: web' },
      row(2),
    ];
    for (const onIsolate of [vi.fn(), null]) {
      render(<SeriesTable {...props({ rows, onIsolate, beside: true })} />);
      const cells = [...document.querySelectorAll('tbody td:first-child')];
      const heard = cells.map((c) => {
        const copy = c.cloneNode(true) as Element;
        for (const e of copy.querySelectorAll('[aria-hidden="true"]')) e.remove();
        return [...copy.querySelectorAll('span')].filter((e) => e.children.length === 0);
      });
      expect(heard[0]?.map((e) => e.textContent)).toEqual([rows[0]?.short]);
      expect(cells[1]?.textContent).toBe(rows[1]?.short);
      const ends = [...document.querySelectorAll('[data-name-end]')];
      expect(ends.map((e) => e.textContent)).toEqual(['c5-x2k90']);
      expect(ends[0]?.nextSibling?.textContent).toBe(', container: web');
      expect(document.querySelector('[data-name-rest]')?.textContent).toBe(', id: /a…b, node: n1');
      expect(document.querySelector('[data-name-brief]')?.textContent).toBe('x2k90, web');
      cleanup();
    }
  });

  it('a name from right to left is never taken apart, and each label is a text of its own', () => {
    const name = 'שירות-תשלומים-ארוך-מאוד-באזור-אירופה';
    const rows = [{ ...row(0), short: `pod: ${name}, container: web` }];
    render(<SeriesTable {...props({ rows, beside: true })} />);
    expect(document.querySelector('[data-name-end]')).toBeNull();
    expect([...document.querySelectorAll('bdi')].map((b) => b.textContent)).toEqual([
      `pod: ${name}`,
      'container: web',
    ]);
  });

  it('sorting, isolation and dimming', () => {
    const p = props({
      sort: { column: 'max', direction: 'descending' },
      isolatedKey: ROWS[1]?.key ?? null,
    });
    render(<SeriesTable {...p} />);
    expect(screen.getByRole('region', { name: caption })).toHaveAttribute('tabindex', '0');
    const table = screen.getByRole('table', { name: caption });
    fireEvent.click(within(table).getByRole('button', { name: 'Max' }));
    expect(p.onSort).toHaveBeenCalledWith('max');
    const headers = within(table).getAllByRole('columnheader');
    expect(headers.map((h) => h.getAttribute('aria-sort'))).toEqual(['none', 'none', 'descending']);
    const b1 = within(table).getByRole('button', { name: 'up{job="1"}' });
    expect(b1).toHaveAttribute('aria-pressed', 'true');
    expect(within(table).getByRole('button', { name: 'up{job="0"}' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    fireEvent.click(within(table).getByRole('button', { name: 'up{job="2"}' }));
    expect(p.onIsolate).toHaveBeenCalledWith(ROWS[2]?.key);
    const body = within(table).getAllByRole('row').slice(1);
    expect(body.map((r) => r.hasAttribute('data-dimmed'))).toEqual([true, false, true]);
    expect(
      within(body[2] as HTMLElement)
        .getAllByRole('cell')
        .map((c) => c.textContent),
    ).toEqual(['up{job="2"}', '2', '20']);
    expect(table.querySelectorAll('[data-swatch]')).toHaveLength(3);
  });

  it('no isolation: plain names, no swatches', () => {
    render(<SeriesTable {...props({ onIsolate: null, swatches: false })} />);
    const table = screen.getByRole('table');
    expect(within(table).queryByRole('button', { name: /^up/ })).toBeNull();
    expect(within(table).getByText('up{job="0"}')).toBeInTheDocument();
    expect(table.querySelectorAll('[data-swatch]')).toHaveLength(0);
  });

  it('600 rows → 500 and the footer', () => {
    const rows = Array.from({ length: 600 }, (_, i) => row(i));
    render(<SeriesTable {...props({ rows, total: 600 })} />);
    expect(screen.getAllByRole('row')).toHaveLength(501);
    expect(screen.getByText('Showing the first 500 of 600 series')).toBeInTheDocument();
  });

  it('SeriesTable columns, maxRows, cellState', () => {
    const rows = [
      { ...row(1), mean: 1, max: 3, last: 1 },
      { ...row(2), mean: 2.5, max: 2.5, last: 2 },
      { ...row(3), mean: 0.5, max: 1, last: 0.5 },
    ];
    render(
      <SeriesTable
        {...props({
          rows,
          total: 3,
          caption: 'Legend',
          columns: ['mean', 'max', 'last'],
          maxRows: 2,
          cellState: (v) => (v !== null && v >= 2.5 ? 'degraded' : null),
        })}
      />,
    );
    const table = screen.getByRole('table', { name: 'Legend' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Series', 'Mean', 'Max', 'Last']);
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(2);
    expect(screen.getByText('Showing the first 2 of 3 series')).toBeInTheDocument();
    const hot = table.querySelectorAll('td[data-state="degraded"]');
    // Row 1's max (3) and row 2's mean and max (2.5).
    expect(hot).toHaveLength(3);
    const first = hot[0] as HTMLElement;
    expect(first.textContent).toContain('◉');
    expect(first.querySelector('[aria-hidden="true"]')?.textContent).toBe('◉');
    expect(within(first).getByText('Degraded')).toBeInTheDocument();
    expect(table.querySelectorAll('td[data-state]')).toHaveLength(3);
  });
});

describe('unit:legend-beside: the table beside a chart', () => {
  const beside = (o: Partial<SeriesTableProps> = {}) =>
    props({ beside: true, columns: ['min', 'last'], selectPanelId: 'p-1', ...o });

  it('has no Select toggle, and says the whole of a row in its title', () => {
    render(<SeriesTable {...beside({ unit: { kind: 'bytes' } })} />);
    const table = screen.getByRole('table', { name: caption });
    const headers = within(table).getAllByRole('columnheader');
    expect(headers.map((h) => h.textContent)).toEqual(['Series', 'Min', 'Last']);
    expect(within(table).queryByRole('button', { name: /^Select/ })).toBeNull();
    const row = within(table).getAllByRole('row')[2] as HTMLElement;
    expect(row).toHaveAttribute('title', 'up{job="1"}\nMin -1 B\nLast 1 B');
    expect(within(row).getAllByRole('cell')[2]).toHaveTextContent('1 B');
  });

  it('the header over a hovered value is the time alone; assistive technology has it whole', () => {
    const hovered = { label: 'Value at 14:05', time: '14:05', values: new Map<string, number>() };
    const sort = { column: 'last', direction: 'descending' } as const;
    render(<SeriesTable {...beside({ hovered, sort })} />);
    const header = screen.getByRole('button', { name: 'Value at 14:05' });
    expect(header.querySelector('[data-hovered-label]')).toHaveTextContent(/^14:05$/);
    expect(header.querySelector('[data-hovered-label]')).toHaveAttribute('aria-hidden', 'true');
    // The title says what the cells do: no value there.
    expect(screen.getAllByRole('row')[2]).toHaveAttribute(
      'title',
      'up{job="1"}\nMin -1\nValue at 14:05 —',
    );
    // No arrow: the time has the column to itself. The column is sorted all the same.
    const arrow = '[aria-hidden]:not([data-hovered-label])';
    expect(header.querySelector(arrow)).toBeNull();
    expect(header.closest('th')).toHaveAttribute('aria-sort', 'descending');
    expect(screen.getByRole('button', { name: 'Min' }).querySelector(arrow)).not.toBeNull();
  });

  it('below nothing of it changes', () => {
    const hovered = { label: 'Value at 14:05', time: '14:05', values: new Map<string, number>() };
    const { container } = render(<SeriesTable {...props({ hovered })} />);
    expect(container.querySelector('tr[title]')).toBeNull();
    expect(container.querySelector('[data-hovered-label]')).toHaveTextContent('Value at 14:05');
  });
});

describe('unit:series-select', () => {
  function hosted(p: SeriesTableProps, sel: Selection | null, api: Partial<InspectorHostApi>) {
    const host: InspectorHostApi = {
      inspect: vi.fn(),
      select: vi.fn(),
      registerMembers: vi.fn(() => () => undefined),
      resolveMembers: vi.fn(() => null),
      registerEscape: vi.fn(() => () => undefined),
      ...api,
    };
    return (
      <InspectorApiContext.Provider value={host}>
        <SelectionContext.Provider value={sel}>
          <SeriesTable {...p} />
        </SelectionContext.Provider>
      </InspectorApiContext.Provider>
    );
  }

  it('a leading "Select <name>" toggle writes the selection; the name still isolates', () => {
    const select = vi.fn();
    const p = props({ selectPanelId: 'p1' });
    const k1 = ROWS[1]?.key ?? '';
    const view = render(hosted(p, null, { select }));
    const toggle = screen.getByRole('button', { name: 'Select up{job="1"}' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle);
    expect(select).toHaveBeenCalledWith(
      { keys: [k1], fromMs: null, toMs: null },
      { kind: 'tableRow', panelId: 'p1' },
    );
    view.rerender(hosted(p, { keys: [k1], fromMs: null, toMs: null }, { select }));
    const pressed = screen.getByRole('button', { name: 'Select up{job="1"}' });
    expect(pressed).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(pressed);
    expect(select).toHaveBeenLastCalledWith(null, { kind: 'tableRow', panelId: 'p1' });
    fireEvent.click(screen.getByRole('button', { name: 'up{job="1"}' }));
    expect(p.onIsolate).toHaveBeenCalledWith(k1);
  });

  it('no host, or no selectPanelId: no toggle column', () => {
    render(<SeriesTable {...props({ selectPanelId: 'p1' })} />);
    expect(screen.queryByRole('button', { name: /^Select / })).toBeNull();
    cleanup();
    render(hosted(props(), null, {}));
    expect(screen.queryByRole('button', { name: /^Select / })).toBeNull();
  });

  it('#535: highlights the emphasised row and reports the row under the pointer or focus', () => {
    const onRowHover = vi.fn();
    const k = ROWS[1]?.key ?? '';
    render(<SeriesTable {...props({ emphasisKey: k, onRowHover })} />);
    const tr = screen.getAllByRole('row').filter((r) => r.hasAttribute('data-hovered'));
    expect(tr).toHaveLength(1);
    expect(tr[0]).toHaveTextContent('up{job="1"}');
    const first = screen.getByRole('button', { name: /up\{job="0"\}/ });
    const row0 = first.closest('tr');
    if (row0 === null) throw new Error('no row');
    fireEvent.pointerEnter(row0);
    expect(onRowHover).toHaveBeenLastCalledWith(ROWS[0]?.key);
    fireEvent.pointerLeave(row0);
    expect(onRowHover).toHaveBeenLastCalledWith(null);
    fireEvent.focus(first);
    expect(onRowHover).toHaveBeenLastCalledWith(ROWS[0]?.key);
    fireEvent.blur(first);
    expect(onRowHover).toHaveBeenLastCalledWith(null);
    cleanup();
  });
});

// #421 (T28-003, ADR-0071): the table's cells in each row's field format; a missing value reads
// the field's no-value text, else '—'.
describe('SeriesTable field formats', () => {
  it('per key', () => {
    const rows: SeriesRow[] = [
      { key: 'k', name: 'k', colourIndex: 0, last: 1.25e9, max: 1.25e9, mean: 1.25e9, min: null },
      { key: 'j', name: 'j', colourIndex: 1, last: null, max: null, mean: null, min: null },
      { key: 'm', name: 'm', colourIndex: 2, last: null, max: null, mean: null, min: null },
      { key: 'o', name: 'o', colourIndex: 3, last: 2048, max: 2048, mean: 2048, min: null },
    ];
    render(
      <SeriesTable
        {...props({
          rows,
          total: rows.length,
          unit: { kind: 'bytes' },
          formats: {
            k: { unit: { kind: 'bits', prefix: 'si' }, decimals: 2, noValue: null },
            j: { unit: { kind: 'bytes' }, decimals: null, noValue: 'n/a' },
          },
        })}
      />,
    );
    const table = screen.getByRole('table', { name: caption });
    const lastCol = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((r) => r.querySelectorAll('td')[1]?.textContent ?? '');
    expect(lastCol).toEqual(['1.25 Gb', 'n/a', '—', '2 KiB']);
    cleanup();
  });
});

/** T22-018, #565: a swatch in its series' own style once a series has one, else a square. */
describe('swatch shapes', () => {
  const PLAIN: LineStyle = { fill: null, stack: null, points: 'auto' };
  const line = (seriesStyle: Record<string, SeriesStyle>, style: LineStyle = PLAIN): VisSpec => ({
    kind: 'line',
    title: '',
    unit: { kind: 'none' },
    axes: [axis('left'), axis('right')],
    style,
    seriesStyle,
  });
  const axis = (side: 'left' | 'right'): AxisSpec => ({
    side,
    scale: { kind: 'linear' },
    softMin: null,
    softMax: null,
    min: null,
    max: null,
    label: '',
    decimals: null,
  });
  const five = [0, 1, 2, 3, 4].map(row);
  const shapes = (spec: VisSpec, o: Partial<SeriesTableProps> = {}): (string | null)[] => {
    const swatchShape = swatchShapes(
      spec,
      five.map((r) => r.key),
    );
    render(
      <SeriesTable
        {...props({ rows: five, ...(swatchShape === null ? {} : { swatchShape }), ...o })}
      />,
    );
    const all = [...document.querySelectorAll('[data-swatch]')];
    cleanup();
    return all.map((x) => x.getAttribute('data-shape'));
  };
  const own = (i: number, s: Partial<LineStyle>, axisSide?: 'right') => ({
    [five[i]?.key ?? '']: {
      ...(axisSide === undefined ? {} : { axis: axisSide }),
      own: { ...PLAIN, ...s },
    },
  });

  it('dashes, dots, a disc and a square beside a plain line', () => {
    const spec = line({
      ...own(1, { dash: [8, 4] }),
      ...own(2, { draw: 'bars' }),
      ...own(3, { draw: 'points' }),
      ...own(4, { dash: 'dot' }),
    });
    expect(shapes(spec)).toEqual(['line', 'dash', 'square', 'disc', 'dot']);
  });

  it('a right series of a bars panel is a line; without an own style every swatch is a square', () => {
    const right = { [five[1]?.key ?? '']: { axis: 'right' as const } };
    const bars: LineStyle = { ...PLAIN, draw: 'bars' };
    expect(shapes(line({ ...right, ...own(2, { width: 3 }) }, bars))).toEqual([
      'square',
      'line',
      'line',
      'square',
      'square',
    ]);
    expect(shapes(line(right, bars))).toEqual([null, null, null, null, null]);
  });

  it('a colour scale paints squares', () => {
    const spec = line(own(1, { dash: 'dot' }));
    expect(shapes(spec, { swatchPaint: () => ({ kind: 'colour', colour: 'red' }) })).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });
});
