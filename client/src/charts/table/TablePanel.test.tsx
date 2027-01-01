/**
 * `unit:table-keys` and `unit:issue-chip` (T22-023, T22-026; #414): the DOM grid's keys, the row
 * pick and range, the header menu, the resize separator, the column move, the caption and the
 * issue chip's focus. The grid is 800 × 280 in jsdom.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { instant } from '../../dev/categorySynth';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import type { Thresholds } from '../../vis/thresholds';
import { DEFAULT_TABLE_OPTIONS, tableModel, type TableModel } from '../../vis/table/model';
import { tableState, type TableState } from '../../vis/table/tableState';
import type { TableReply, TableRequest } from '../../vis/table/table.worker';
import { setTableViewEnv, type TableWorkerLike } from '../../vis/table/viewClient';
import { TablePanel, type TablePanelProps } from './TablePanel';

const VIEW_H = 280;
let restore: () => void = () => undefined;

function installGridLayout(): () => void {
  const names = ['clientWidth', 'clientHeight', 'offsetWidth', 'offsetHeight'] as const;
  const saved = names.map(
    (n) => [n, Object.getOwnPropertyDescriptor(HTMLElement.prototype, n)] as const,
  );
  for (const n of names) {
    const base = Object.getOwnPropertyDescriptor(HTMLElement.prototype, n);
    Object.defineProperty(HTMLElement.prototype, n, {
      configurable: true,
      get(this: HTMLElement): number {
        if (this.getAttribute('role') === 'grid') return n.endsWith('Width') ? 800 : VIEW_H;
        const v: unknown = base?.get?.call(this);
        return typeof v === 'number' ? v : 0;
      },
    });
  }
  return () => {
    for (const [n, d] of saved) {
      if (d === undefined) Reflect.deleteProperty(HTMLElement.prototype, n);
      else Object.defineProperty(HTMLElement.prototype, n, d);
    }
  };
}

beforeEach(() => {
  installResizeObserver();
  restore = installGridLayout();
});
afterEach(() => {
  restore();
  vi.restoreAllMocks();
});

const TH: Thresholds = {
  direction: 'above',
  steps: [
    { value: 50, state: 'watch', label: '' },
    { value: 90, state: 'failing', label: '' },
  ],
};

/** 40 hosts of 2 jobs; values 0…39 with hosts 7 and 31 failing (95) and 12 at watch (60). */
function model(thresholds: Thresholds | null = TH): TableModel {
  const r = instant(
    Array.from({ length: 40 }, (_, i) => ({
      labels: { host: `h-${String(i).padStart(2, '0')}`, job: i % 2 === 0 ? 'api' : 'web' },
      value: i === 7 || i === 31 ? 95 : i === 12 ? 60 : i,
    })),
  );
  return tableModel([{ ref: 'A', legendFormat: null, result: r }], null, DEFAULT_TABLE_OPTIONS, {
    unit: { kind: 'none' },
    thresholds,
    legendFormat: null,
  });
}

function Harness(
  p: Omit<TablePanelProps, 'state' | 'onState'> & {
    onStateSpy?: (s: TableState) => void;
    init?: (s: TableState) => TableState;
  },
) {
  const { onStateSpy, init, ...rest } = p;
  const [state, setState] = useState(() => {
    const s = tableState(undefined, p.model.fields);
    return init?.(s) ?? s;
  });
  return (
    <TablePanel
      {...rest}
      state={state}
      onState={(s) => {
        onStateSpy?.(s);
        setState(s);
      }}
    />
  );
}

const base = (m: TableModel) => ({
  model: m,
  title: 'Hosts',
  timeZone: 'UTC',
  selection: null,
});

const focused = (): { row: string | undefined; col: string | undefined } => {
  const el = document.activeElement as HTMLElement | null;
  return { row: el?.dataset['row'], col: el?.dataset['col'] };
};

describe('unit:table-keys (grid)', () => {
  it('a grid with every row and column counted, the caption and the header first in the tab order', () => {
    render(<Harness {...base(model())} />);
    const grid = screen.getByRole('grid', { name: 'Hosts' });
    expect(grid).toHaveAttribute('aria-rowcount', '41');
    expect(grid).toHaveAttribute('aria-colcount', '3');
    expect(screen.getByText('40 of 40 rows')).toBeInTheDocument();
    const headers = within(grid).getAllByRole('columnheader');
    expect(headers.map((h) => h.textContent)).toEqual([
      expect.stringContaining('host'),
      expect.stringContaining('job'),
      expect.stringContaining('Value'),
    ]);
    expect(headers[0]).toHaveAttribute('tabindex', '0');
  });

  it('arrows, Home/End, Ctrl+Home/End and PageDown move the cell focus', async () => {
    render(<Harness {...base(model())} />);
    const grid = screen.getByRole('grid', { name: 'Hosts' });
    within(grid).getAllByRole('columnheader')[0]?.focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(focused()).toEqual({ row: '0', col: '0' });
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    expect(focused()).toEqual({ row: '0', col: '2' });
    await userEvent.keyboard('{Home}');
    expect(focused()).toEqual({ row: '0', col: '0' });
    await userEvent.keyboard('{End}');
    expect(focused()).toEqual({ row: '0', col: '2' });
    await userEvent.keyboard('{PageDown}');
    expect(Number(focused().row)).toBeGreaterThan(5);
    await userEvent.keyboard('{Control>}{End}{/Control}');
    expect(focused()).toEqual({ row: '39', col: '2' });
    await userEvent.keyboard('{Control>}{Home}{/Control}');
    expect(focused()).toEqual({ row: '0', col: '0' });
  });

  it('Enter picks the row; Shift+↓ selects a range; Ctrl+click toggles one row', async () => {
    const onPick = vi.fn();
    const onSelectRows = vi.fn();
    render(<Harness {...base(model())} onPick={onPick} onSelectRows={onSelectRows} />);
    const grid = screen.getByRole('grid', { name: 'Hosts' });
    within(grid).getAllByRole('columnheader')[0]?.focus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    expect(onPick).toHaveBeenCalledWith(1, 'keyboard', expect.any(HTMLElement));
    await userEvent.keyboard('{Shift>}{ArrowDown}{ArrowDown}{/Shift}');
    expect(onSelectRows).toHaveBeenLastCalledWith([1, 2, 3]);
    const row5 = grid.querySelector('[role="row"][data-index="5"]');
    expect(row5).not.toBeNull();
    fireEvent.click(row5 as Element, { ctrlKey: true });
    expect(onSelectRows).toHaveBeenLastCalledWith([1, 2, 3, 5]);
    fireEvent.click(row5 as Element, { metaKey: true });
    expect(onSelectRows).toHaveBeenLastCalledWith([1, 2, 3]);
    fireEvent.click(row5 as Element);
    expect(onPick).toHaveBeenLastCalledWith(5, 'pointer', expect.any(HTMLElement));
  });

  it('a header click sorts asc, desc, none; aria-sort names the first key', async () => {
    render(<Harness {...base(model())} />);
    const grid = screen.getByRole('grid', { name: 'Hosts' });
    const value = within(grid).getAllByRole('columnheader')[2] as HTMLElement;
    await userEvent.click(within(value).getByRole('button', { name: /Sort by Value/ }));
    expect(value).toHaveAttribute('aria-sort', 'ascending');
    await userEvent.click(within(value).getByRole('button', { name: /Sort by Value/ }));
    expect(value).toHaveAttribute('aria-sort', 'descending');
    const first = grid.querySelector('[role="row"][data-index="0"] [data-col="0"]');
    expect(first).toHaveTextContent(/h-07|h-31/);
    await userEvent.click(within(value).getByRole('button', { name: /Sort by Value/ }));
    expect(value).toHaveAttribute('aria-sort', 'none');
  });

  it('Enter on a header opens its menu; Hide hides the column', async () => {
    render(<Harness {...base(model())} />);
    const grid = screen.getByRole('grid', { name: 'Hosts' });
    within(grid).getAllByRole('columnheader')[1]?.focus();
    await userEvent.keyboard('{Enter}');
    const menu = await screen.findByRole('menu', { name: 'Column menu: job' });
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Hide' }));
    expect(screen.getByRole('grid')).toHaveAttribute('aria-colcount', '2');
  });

  it('the resize separator: ±8 px by arrow, ±32 with Shift', async () => {
    const spy = vi.fn();
    render(<Harness {...base(model())} onStateSpy={spy} />);
    const sep = screen.getByRole('separator', { name: 'Resize host' });
    const start = Number(sep.getAttribute('aria-valuenow'));
    sep.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(sep).toHaveAttribute('aria-valuenow', String(start + 8));
    await userEvent.keyboard('{Shift>}{ArrowRight}{/Shift}');
    expect(sep).toHaveAttribute('aria-valuenow', String(start + 40));
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        columns: expect.arrayContaining([
          expect.objectContaining({ field: 'host', width: start + 40 }),
        ]) as unknown,
      }),
    );
  });

  it('columns share the room left over; a width the user set and the frozen offsets are fixed', async () => {
    const init = (s: TableState): TableState => ({ ...s, frozen: 2 });
    render(<Harness {...base(model())} init={init} />);
    const grid = screen.getByRole('grid', { name: 'Hosts' });
    const tracks = (): string => grid.style.getPropertyValue('--table-template');
    const sep = screen.getByRole('separator', { name: 'Resize host' });
    const own = screen
      .getAllByRole('separator')
      .map((x) => Number(x.getAttribute('aria-valuenow')));
    const share = (w: number | undefined): string => `minmax(${String(w)}px, ${String(w)}fr)`;
    expect(tracks()).toBe(own.map(share).join(' '));
    // The offsets are the least widths: they hold once the table scrolls sideways, with no room over.
    expect(grid.style.getPropertyValue('--table-left-0')).toBe('0px');
    expect(grid.style.getPropertyValue('--table-left-1')).toBe(`${String(own[0])}px`);
    sep.focus();
    await userEvent.keyboard('{ArrowRight}');
    const set = (own[0] ?? 0) + 8;
    expect(tracks()).toBe([`${String(set)}px`, ...own.slice(1).map(share)].join(' '));
    expect(grid.style.getPropertyValue('--table-left-1')).toBe(`${String(set)}px`);
    expect(grid.style.getPropertyValue('--table-width')).toBe(
      `${String(own.reduce((a, b) => a + b, 8))}px`,
    );
  });

  it('a stretched column resizes from its width on screen by a drag', () => {
    const spy = vi.fn();
    render(<Harness {...base(model())} onStateSpy={spy} />);
    const grid = screen.getByRole('grid', { name: 'Hosts' });
    const head = within(grid).getAllByRole('columnheader')[0] as HTMLElement;
    vi.spyOn(head, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 300, 28));
    const sep = screen.getByRole('separator', { name: 'Resize host' });
    sep.setPointerCapture = vi.fn();
    const width = (w: number): unknown =>
      expect.objectContaining({
        columns: expect.arrayContaining([
          expect.objectContaining({ field: 'host', width: w }),
        ]) as unknown,
      });
    fireEvent.pointerDown(sep, { clientX: 300, pointerId: 1 });
    fireEvent.pointerMove(sep, { clientX: 310, pointerId: 1 });
    // The dragged column alone is fixed while it moves.
    expect(grid.style.getPropertyValue('--table-template')).toMatch(/^310px minmax\(/);
    fireEvent.pointerUp(sep, { clientX: 320, pointerId: 1 });
    expect(spy).toHaveBeenLastCalledWith(width(320));
  });

  it('a focused separator says the width on screen, and its keys start from it', async () => {
    const spy = vi.fn();
    render(<Harness {...base(model())} onStateSpy={spy} />);
    const grid = screen.getByRole('grid', { name: 'Hosts' });
    const head = within(grid).getAllByRole('columnheader')[0] as HTMLElement;
    vi.spyOn(head, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 28));
    const sep = screen.getByRole('separator', { name: 'Resize host' });
    act(() => {
      sep.focus();
    });
    expect(sep).toHaveAttribute('aria-valuenow', '400');
    await userEvent.keyboard('{ArrowLeft}');
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        columns: expect.arrayContaining([
          expect.objectContaining({ field: 'host', width: 392 }),
        ]) as unknown,
      }),
    );
    expect(sep).toHaveAttribute('aria-valuenow', '392');
  });

  it('Alt+Shift+→ on a header moves its column right', async () => {
    render(<Harness {...base(model())} />);
    const grid = screen.getByRole('grid', { name: 'Hosts' });
    within(grid).getAllByRole('columnheader')[0]?.focus();
    await userEvent.keyboard('{Alt>}{Shift>}{ArrowRight}{/Shift}{/Alt}');
    const names = within(grid)
      .getAllByRole('columnheader')
      .map((h) => h.dataset['field']);
    expect(names).toEqual(['job', 'host', 'Value']);
  });

  it('a filter narrows the rows and the caption says so', async () => {
    render(<Harness {...base(model())} />);
    const grid = screen.getByRole('grid', { name: 'Hosts' });
    within(grid).getAllByRole('columnheader')[1]?.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(
      within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Filter…' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Filter job' });
    await userEvent.type(within(dialog).getByRole('textbox', { name: 'Contains' }), 'api');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Apply' }));
    expect(screen.getByText('20 of 40 rows')).toBeInTheDocument();
  });
});

describe('unit:table-filter-state', () => {
  const by = (pattern: string) => (s: TableState) => ({
    ...s,
    filters: [{ field: 'job', op: 'regex' as const, pattern }],
  });
  const head = (): HTMLElement => {
    const own = screen.getAllByRole('columnheader').find((h) => h.dataset['field'] === 'job');
    if (own === undefined) throw new Error('no column');
    return own;
  };

  it('a saved filter that can’t be used says so at its column and over the table, and never "Filtered"', async () => {
    render(<Harness {...base(model())} init={by('(?=a)')} />);
    expect(screen.getByText('40 of 40 rows, 1 filter isn’t used')).toBeInTheDocument();
    expect(within(head()).queryByText('Filtered')).toBeNull();
    const why = within(head()).getByRole('button', { name: /^Not filtered: .*can’t be used here/ });
    // It opens the filter to change it.
    await userEvent.click(why);
    expect(await screen.findByRole('dialog', { name: 'Filter job' })).toBeInTheDocument();
  });

  /** Workers that answer when they are told to, each with what it was asked. */
  const fakeWorkers = () => {
    const all: { asked: TableRequest[]; w: TableWorkerLike; say: (r: object) => Promise<void> }[] =
      [];
    setTableViewEnv({
      createWorker: () => {
        const asked: TableRequest[] = [];
        const w: TableWorkerLike = {
          postMessage: (m) => void asked.push(m),
          onmessage: null,
          onerror: null,
          terminate: () => undefined,
        };
        const say = async (r: object) => {
          const last = asked.at(-1);
          const runId = last?.type === 'view' ? last.runId : 0;
          await act(async () => {
            w.onmessage?.({
              data: { runId, groups: null, issues: [], ...r },
            } as unknown as MessageEvent<TableReply>);
            await Promise.resolve();
          });
        };
        all.push({ asked, w, say });
        return w;
      },
    });
    return all;
  };
  afterEach(() => {
    setTableViewEnv(null);
  });
  const large = (n = 2_001) =>
    tableModel(
      [
        {
          ref: 'A',
          legendFormat: null,
          result: instant(
            Array.from({ length: n }, (_, i) => ({
              labels: { host: String(i), job: 'api' },
              value: i,
            })),
          ),
        },
      ],
      null,
      DEFAULT_TABLE_OPTIONS,
      { unit: { kind: 'none' }, thresholds: null, legendFormat: null },
    );

  it('one that worked and is too much for the page after a refresh goes to the worker, and says so if it is for that, too', async () => {
    const workers = fakeWorkers();
    const m = model();
    const init = by('(\\w+\\s?)+(a|a)*a{50}:|^api$');
    const { rerender } = render(<Harness {...base(m)} init={init} />);
    expect(screen.getByText('20 of 40 rows')).toBeInTheDocument();
    expect(within(head()).getByText('Filtered')).toBeInTheDocument();
    expect(workers).toHaveLength(0);
    const more = {
      ...m,
      num: new Map(m.num),
      dict: m.dict.map((x) => `${x}${'a'.repeat(500_000)}`),
    };
    rerender(<Harness {...base(more)} init={init} />);
    expect(screen.getByText('Filtering 40 rows…')).toBeInTheDocument();
    expect(within(head()).queryByText('Filtered')).toBeNull();
    const order = Uint32Array.from({ length: 40 }, (_, i) => i);
    const issues = [{ index: 0, id: 'table.filter.regexWork', values: {} }];
    await workers[0]?.say({ order, total: 40, shown: 40, issues });
    expect(screen.getByText('40 of 40 rows, 1 filter isn’t used')).toBeInTheDocument();
    expect(
      within(head()).getByRole('button', { name: /^Not filtered: .*too much work/ }),
    ).toBeInTheDocument();
  });

  it('while the worker is at it, and when it fails, nothing says "Filtered"', async () => {
    const workers = fakeWorkers();
    render(<Harness {...base(large())} init={by('api')} />);
    expect(screen.getByText('Filtering 2,001 rows…')).toBeInTheDocument();
    expect(within(head()).queryByText('Filtered')).toBeNull();
    await act(async () => {
      workers[0]?.w.onerror?.(new Event('error'));
      await Promise.resolve();
    });
    expect(screen.getByText('2,001 of 2,001 rows, 1 filter isn’t used')).toBeInTheDocument();
  });

  it('a table and its full screen are both filtered, each by a worker of its own, also after new data', async () => {
    const workers = fakeWorkers();
    const ended = vi.fn();
    const both = (m: TableModel, isTwice = true) => (
      <>
        <Harness {...base(m)} init={by('api')} />
        {isTwice && <Harness {...base(m)} init={by('api')} />}
      </>
    );
    const { rerender } = render(both(large()));
    expect(workers).toHaveLength(2);
    rerender(both(large()));
    await act(() => Promise.resolve());
    expect(screen.getAllByText('Filtering 2,001 rows…')).toHaveLength(2);
    // The data of before, then the new ones.
    for (const { say } of [...workers, ...workers])
      await say({ order: Uint32Array.from([1, 2]), total: 2_001, shown: 2 });
    expect(screen.getAllByText('2 of 2,001 rows')).toHaveLength(2);
    // The one that goes takes its worker along.
    for (const { w } of workers) w.terminate = ended;
    rerender(both(large(), false));
    expect(ended).toHaveBeenCalledTimes(1);
  });

  /** What is shown of the column `host`, from above. */
  const hosts = () =>
    [...document.querySelectorAll('[role="row"][data-index]')]
      .sort((a, b) => Number(a.getAttribute('data-index')) - Number(b.getAttribute('data-index')))
      .map((r) => r.querySelectorAll('[role="gridcell"]')[0]?.textContent);

  it('the rows shown last stay until the worker has the new ones, also in a small table', async () => {
    const workers = fakeWorkers();
    const init = (s: TableState): TableState => ({
      ...by('(\\w+\\s?)+(a|a)*a{50}:|^api$')(s),
      sort: [{ field: 'host', dir: 'desc' }],
    });
    const m = model();
    const { rerender } = render(<Harness {...base(m)} init={init} />);
    const before = hosts();
    expect(before[0]).toBe('h-38');
    const more = {
      ...m,
      num: new Map(m.num),
      dict: m.dict.map((x) => (x === 'web' ? 'web'.repeat(200_000) : x)),
    };
    rerender(<Harness {...base(more)} init={init} />);
    expect(screen.getByText('Filtering 40 rows…')).toBeInTheDocument();
    expect(hosts()).toEqual(before);
    await workers[0]?.say({ order: Uint32Array.from([4, 2]), total: 40, shown: 2 });
    expect(hosts()).toEqual(['h-04', 'h-02']);
    // And so at each refresh.
    rerender(<Harness {...base({ ...more, num: new Map(m.num) })} init={init} />);
    expect(hosts()).toEqual(['h-04', 'h-02']);
  });

  it('new data wait for the run that is under way, the newest alone; another filter doesn’t', async () => {
    const workers = fakeWorkers();
    const views = () => workers[0]?.asked.filter((x) => x.type === 'view').length;
    const { rerender } = render(<Harness {...base(large())} init={by('api')} />);
    for (let i = 0; i < 3; i++) rerender(<Harness {...base(large(2_002 + i))} init={by('api')} />);
    expect(views()).toBe(1);
    await workers[0]?.say({ order: Uint32Array.from([7]), total: 2_001, shown: 1 });
    // What was found in the data of before is shown, and the newest are asked for.
    expect(hosts()).toEqual(['7']);
    expect(screen.getByText('Filtering 2,004 rows…')).toBeInTheDocument();
    expect(views()).toBe(2);
    expect(workers[0]?.asked.filter((x) => x.type === 'model')).toHaveLength(2);
    await workers[0]?.say({ order: Uint32Array.from([2_003]), total: 2_004, shown: 1 });
    expect(hosts()).toEqual(['2003']);
    expect(screen.getByText('1 of 2,004 rows')).toBeInTheDocument();
    expect(views()).toBe(2);
  });

  it('a filter that is too much work is told also while the next data are filtered', async () => {
    const workers = fakeWorkers();
    const { rerender } = render(<Harness {...base(large())} init={by('api')} />);
    rerender(<Harness {...base(large(2_002))} init={by('api')} />);
    const order = Uint32Array.from({ length: 2_001 }, (_, i) => i);
    const issues = [{ index: 0, id: 'table.filter.regexWork', values: {} }];
    await workers[0]?.say({ order, total: 2_001, shown: 2_001, issues });
    expect(
      within(head()).getByRole('button', { name: /^Not filtered: .*too much work/ }),
    ).toBeInTheDocument();
    expect(screen.getByText(/, 1 filter isn’t used$/)).toBeInTheDocument();
  });

  it('a filter that is cleared on a small table tells the worker that nobody waits', async () => {
    const workers = fakeWorkers();
    const m = model();
    const dear = { ...m, dict: m.dict.map((x) => `${x}${'a'.repeat(500_000)}`) };
    render(<Harness {...base(dear)} init={by('(\\w+\\s?)+(a|a)*a{50}:')} />);
    expect(workers[0]?.asked.at(-1)?.type).toBe('view');
    act(() => {
      head().focus();
    });
    await userEvent.keyboard('{Enter}');
    await userEvent.click(
      within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Filter…' }),
    );
    const box = await screen.findByRole('dialog', { name: 'Filter job' });
    await userEvent.click(within(box).getByRole('button', { name: 'Clear' }));
    expect(screen.getByText('40 of 40 rows')).toBeInTheDocument();
    expect(workers[0]?.asked.at(-1)?.type).toBe('stop');
  });

  it('while the worker filters anew, the open box doesn’t show the fault of before', async () => {
    const workers = fakeWorkers();
    const m = large();
    const field = (name: string, pattern: string) => ({
      field: name,
      op: 'regex' as const,
      pattern,
    });
    const two = (s: TableState) => ({ ...s, filters: [field('job', '(?=a)'), field('host', '1')] });
    render(<Harness {...base(m)} init={two} />);
    const order = Uint32Array.from([1]);
    const issues = [{ index: 0, id: 'table.filter.regexInvalid', values: {} }];
    await workers[0]?.say({ order, total: 2_001, shown: 1, issues });
    await userEvent.click(within(head()).getByRole('button', { name: /^Not filtered/ }));
    const box = await screen.findByRole('dialog', { name: 'Filter job' });
    expect(within(box).getByRole('alert')).toHaveTextContent('can’t be used here');
    await userEvent.click(within(box).getByRole('button', { name: 'Clear' }));
    // Now the host's filter is the first, and the answer is still that of before.
    const own = screen.getAllByRole('columnheader').find((h) => h.dataset['field'] === 'host');
    own?.focus();
    await userEvent.keyboard('{Enter}');
    await userEvent.click(
      within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Filter…' }),
    );
    const other = await screen.findByRole('dialog', { name: 'Filter host' });
    expect(within(other).queryByRole('alert')).toBeNull();
  });
});

describe('unit:issue-chip (table)', () => {
  it('the chip counts every row and its press focuses the first failing row', async () => {
    render(<Harness {...base(model())} />);
    const chip = screen.getByRole('button', { name: /2 failing, 1 watch/ });
    expect(chip).toHaveTextContent('■ 2 failing · ◐ 1 watch');
    await act(async () => {
      await userEvent.click(chip);
    });
    const el = document.activeElement as HTMLElement;
    expect(el.closest('[role="row"]')).toHaveAttribute('data-index', '7');
  });

  it('Show issues only keeps the non-OK rows; no thresholds, no chip', async () => {
    const { unmount } = render(<Harness {...base(model())} />);
    await userEvent.click(screen.getByRole('button', { name: 'Show issues only' }));
    expect(screen.getByText('3 of 40 rows')).toBeInTheDocument();
    unmount();
    render(<Harness {...base(model(null))} />);
    expect(screen.queryByRole('button', { name: /failing/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show issues only' })).toBeNull();
  });
});
