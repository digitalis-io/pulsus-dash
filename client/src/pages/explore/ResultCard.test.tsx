/**
 * The Explore bar chart's table view (plan #173 Part 3b §4.4; T22-013, VIZ-066): Shift+T opens and
 * closes it with focus following, also from the `tooSmall` notice.
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOTTOM } from '../../engine/canvas2d/layout';
import { BARS_Q, BY_VERSION_RANGE } from '../../test/exploreBarsKit';
import {
  EMPTY_COMPLETENESS,
  openExplore,
  plannedAs,
  range,
  ready,
  ser,
  spyRange,
  url,
} from '../../test/exploreTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import { installGridLayout } from '../../test/fakeLayout';
import { F } from '../../test/fakePromSource';
import { installResizeObserver, resizeOf } from '../../test/fakeResizeObserver';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

let restoreLayout: () => void = () => undefined;

beforeEach(() => {
  restoreLayout = installGridLayout();
  installResizeObserver();
  fakeEditorSource.data = F;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () =>
      ({
        font: '',
        measureText: (s: string) => ({ width: 6 * Array.from(s).length }),
      }) as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  restoreLayout();
  vi.restoreAllMocks();
});

function shiftT(el: Element): void {
  act(() => {
    fireEvent.keyDown(el, { key: 'T', shiftKey: true });
  });
}

async function cell(): Promise<Element> {
  return waitFor(() => {
    const c = document.querySelector('[data-category-cell]');
    expect(c).not.toBeNull();
    return c as Element;
  });
}

describe('Explore table (#173 Part 3b §4.4)', () => {
  it('Shift+T opens and closes the table; at tooSmall from the notice too', async () => {
    const t = openExplore(url(BARS_Q, '&vis=barchart'));
    spyRange(t.api, [BY_VERSION_RANGE]);
    await ready();
    const c = await cell();
    act(() => {
      resizeOf(c, 600, 240);
    });
    const list = await screen.findByRole('listbox');
    shiftT(list);
    const grid = await screen.findByRole('grid', { name: 'Query result' });
    expect(grid.querySelectorAll('[role=rowgroup]:last-child [role=row]')).toHaveLength(5);
    expect(document.activeElement).toBe(grid);
    shiftT(grid);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('listbox'));
    });

    act(() => {
      resizeOf(c, 600, 20 + 8 + BOTTOM);
    });
    const notice = await screen.findByRole('group', {
      name: 'Query result: panel too small — press Shift+T for the table',
    });
    for (let i = 0; i < 40 && document.activeElement !== notice; i++) await t.user.tab();
    expect(document.activeElement).toBe(notice);
    shiftT(notice);
    const all = await screen.findByRole('grid', { name: 'Query result' });
    expect(all).toHaveAttribute('aria-rowcount', '6');
    shiftT(all);
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole('group', {
          name: 'Query result: panel too small — press Shift+T for the table',
        }),
      );
    });
  });
});

// T22-004: in one card, the pie, its legend and the series table give a series one colour.
describe('Explore pie and its table', () => {
  it('parts whose keys have one colour: the table’s swatches are the slices’', async () => {
    const t = openExplore(url(BARS_Q, '&vis=pie'));
    // The low three bits of a key are its own colour: 6, 6, 0, 3, 3 and 1.
    const parts = [0x06, 0x16, 0x20, 0x33, 0x43, 0x51].map((k, i) =>
      ser(k, { version: `2.3${String(i)}` }, [6 - i, 6 - i]),
    );
    spyRange(t.api, [range(parts, EMPTY_COMPLETENESS, plannedAs(BARS_Q))]);
    await ready();
    const area = await waitFor(() => {
      const el = document.querySelector('[data-pie-area]');
      expect(el).not.toBeNull();
      return el as Element;
    });
    act(() => {
      resizeOf(area, 260, 260);
    });
    /** Each version's swatch class number, read from `rows`. */
    const colours = (rows: string, swatch: string): Record<string, string | undefined> =>
      Object.fromEntries(
        [...document.querySelectorAll(rows)].map((r) => [
          /2\.3\d/.exec(r.textContent)?.[0] ?? '',
          /(?:^|[ _])(?:s|swatch)([1-8])(?:$|[ _])/.exec(
            r.querySelector(swatch)?.className ?? '',
          )?.[1],
        ]),
      );
    const pie = colours('[data-legend-key]', 'span');
    expect(Object.values(pie)).not.toContain(undefined);
    expect(new Set(Object.values(pie)).size).toBe(6);
    expect(colours('tbody tr', '[data-swatch]')).toEqual(pie);
  });
});
