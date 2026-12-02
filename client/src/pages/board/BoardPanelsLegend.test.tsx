/**
 * Board panel legends and stat tiles (plan #64 Part B §4.4, §4.5, Appendix B.4): the legend table
 * with mean, max and last and their threshold states, the compact legend of short panels, local
 * isolation, and the stat tile's state chip and threshold text.
 */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import type { RangeResult } from '../../data/decode';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { formatValue } from '../../i18n/format';
import {
  frameOf,
  lastData,
  openBoard,
  ready,
  settled,
  show,
  type Board,
} from '../../test/boardPanelKit';
import { panel, panelOf } from '../../test/boardTestKit';
import { range, ser } from '../../test/exploreTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver, resizeOf } from '../../test/fakeResizeObserver';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
});

afterEach(() => {
  cleanup();
  uninstallIntersectionObserver();
});

type Vis = DataPanelSpec['vis'];
type Steps = NonNullable<Vis['thresholds']>['steps'];

/** B.4 legend matrix L: three series and thresholds above watch 1.5 / degraded 2.5. */
const L: RangeResult = range([
  ser(1, { instance: 'a' }, [1, 3, 1]),
  ser(2, { instance: 'b' }, [2, 2, 2]),
  ser(3, { instance: 'c' }, [1, 1, 0.5]),
]);
const ABOVE: Vis['thresholds'] = {
  direction: 'above',
  steps: [
    { value: 1.5, state: 'watch', label: '' },
    { value: 2.5, state: 'degraded', label: '' },
  ],
};
/** Per row a, b, c: the `data-state` of Mean, Max, Last ('' = none). */
const MATRIX = [
  ['watch', 'degraded', ''],
  ['watch', 'watch', 'watch'],
  ['', '', ''],
];

function withVis(vis: Vis, g?: readonly [number, number, number, number]): DataPanelSpec {
  return { ...panel('p-1', 'Memory', 'node_memory_free_bytes', 'line', g), vis };
}

async function openWith(p: DataPanelSpec, result: RangeResult = L): Promise<Board> {
  const t = openBoard([p]);
  t.range.mockResolvedValue(result);
  await ready(p.title);
  show(p.title);
  await settled(t, p.title);
  return t;
}

function stackOf(title: string): HTMLElement {
  const s = panelOf(title).querySelector<HTMLElement>('[data-legend]');
  expect(s, `no frame stack in ${title}`).not.toBeNull();
  if (s === null) throw new Error(`no frame stack in ${title}`);
  return s;
}

/** The `data-state` of every numeric cell, by body row. */
function states(table: HTMLElement): string[][] {
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((r) =>
      within(r)
        .getAllByRole('cell')
        // The Select toggle (T25-016) and Series cells come first.
        .slice(2)
        .map((c) => c.getAttribute('data-state') ?? ''),
    );
}

const headers = (table: HTMLElement): string[] =>
  within(table)
    .getAllByRole('columnheader')
    .map((h) => h.textContent);

const seriesCount = (t: Board, title: string): number | null => {
  const d = lastData(t, title);
  return d?.kind === 'series' ? d.series.length : null;
};

describe('board legend (#64 Part B §4.5)', () => {
  it('legend: mean, max, last with states', async () => {
    await openWith(withVis({ kind: 'line', thresholds: ABOVE }));
    const legend = await waitFor(() => {
      const el = panelOf('Memory').querySelector<HTMLElement>('[data-panel-legend="table"]');
      expect(el, 'no legend').not.toBeNull();
      if (el === null) throw new Error('no legend');
      return el;
    });
    const table = within(legend).getByRole('table');
    expect(headers(table)).toEqual(['Select', 'Series', 'Mean', 'Max', 'Last']);
    expect(states(table)).toEqual(MATRIX);
    const degraded = table.querySelector<HTMLElement>('td[data-state="degraded"]');
    expect(degraded?.textContent.startsWith('◉')).toBe(true);
  });

  it('legend hidden', async () => {
    await openWith(withVis({ kind: 'line', thresholds: ABOVE, legend: { mode: 'hidden' } }));
    expect(panelOf('Memory').querySelector('[data-panel-legend]')).toBeNull();
    expect(stackOf('Memory')).toHaveAttribute('data-legend', 'hidden');
  });

  it('four-row panel: compact legend, reachable by keyboard', async () => {
    const t = await openWith(withVis({ kind: 'line', thresholds: ABOVE }, [0, 0, 6, 4]));
    act(() => {
      resizeOf(stackOf('Memory'), 1000, 156);
    });
    const compact = await waitFor(() => {
      const el = panelOf('Memory').querySelector<HTMLElement>('[data-panel-legend="compact"]');
      expect(el, 'no compact legend').not.toBeNull();
      if (el === null) throw new Error('no compact legend');
      return el;
    });
    const items = compact.querySelectorAll<HTMLElement>('[data-legend-item]');
    expect(items).toHaveLength(3);
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Panel menu: Memory' }).focus();
    for (let i = 0; i < 5 && document.activeElement !== items[0]; i++) await user.tab();
    expect(items[0]).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(items[0]).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => {
      expect(seriesCount(t, 'Memory')).toBe(1);
    });
    const button = within(compact).getByRole('button', { name: 'Legend table' });
    for (let i = 0; i < 5 && document.activeElement !== button; i++) await user.tab();
    expect(button).toHaveFocus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', {
      name: 'Legend. Choose a series to show it alone; choose it again to show all.',
    });
    const table = within(dialog).getByRole('table');
    expect(headers(table)).toEqual(['Select', 'Series', 'Mean', 'Max', 'Last']);
    expect(states(table)).toEqual(MATRIX);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    // React Aria returns focus to the trigger in the next animation frame.
    await waitFor(() => {
      expect(button).toHaveFocus();
    });
  });

  it('table layout from 240 px', async () => {
    await openWith(withVis({ kind: 'line', thresholds: ABOVE }));
    const legend = (): string | null =>
      panelOf('Memory').querySelector('[data-panel-legend]')?.getAttribute('data-panel-legend') ??
      null;
    act(() => {
      resizeOf(stackOf('Memory'), 1000, 240);
    });
    await waitFor(() => {
      expect(legend()).toBe('table');
    });
    act(() => {
      resizeOf(stackOf('Memory'), 1000, 239);
    });
    await waitFor(() => {
      expect(legend()).toBe('compact');
    });
  });

  it('legend row isolates locally', async () => {
    const t = await openWith(withVis({ kind: 'line', thresholds: ABOVE }));
    const calls = t.range.mock.calls.length;
    const legend = await waitFor(() => {
      const el = panelOf('Memory').querySelector<HTMLElement>('[data-panel-legend="table"]');
      expect(el, 'no legend').not.toBeNull();
      if (el === null) throw new Error('no legend');
      return el;
    });
    expect(seriesCount(t, 'Memory')).toBe(3);
    const user = userEvent.setup();
    await user.click(within(legend).getByRole('button', { name: '{instance="a"}' }));
    await waitFor(() => {
      expect(seriesCount(t, 'Memory')).toBe(1);
    });
    expect(frameOf(t, 'Memory')).toBeDefined();
    expect(t.range.mock.calls.length).toBe(calls);
    await user.click(within(legend).getByRole('button', { name: '{instance="a"}' }));
    await waitFor(() => {
      expect(seriesCount(t, 'Memory')).toBe(3);
    });
  });
});

// unit:legend-list (#295): the list legend, at the bottom or the right, with or without the last
// value; it isolates like the table and is the same at every panel height.
describe('board list legend (#295)', () => {
  const listOf = async (): Promise<HTMLElement> =>
    waitFor(() => {
      const el = panelOf('Memory').querySelector<HTMLElement>('[data-panel-legend="list"]');
      expect(el, 'no list legend').not.toBeNull();
      if (el === null) throw new Error('no list legend');
      return el;
    });

  it('bottom list with the last values, at every height', async () => {
    await openWith(withVis({ kind: 'line', thresholds: ABOVE, legend: { mode: 'list' } }));
    const list = await listOf();
    expect(stackOf('Memory')).toHaveAttribute('data-legend', 'list');
    expect(stackOf('Memory')).toHaveAttribute('data-legend-placement', 'bottom');
    const items = list.querySelectorAll<HTMLElement>('[data-legend-item]');
    expect([...items].map((i) => i.getAttribute('title'))).toEqual([
      '{instance="a"}',
      '{instance="b"}',
      '{instance="c"}',
    ]);
    // Each item: swatch, name and its last value; a threshold state's value has its glyph.
    expect(items[0]?.querySelector('[data-swatch]')).not.toBeNull();
    const values = [...list.querySelectorAll('[data-legend-value]')];
    expect(values.map((v) => v.getAttribute('data-state'))).toEqual([null, 'watch', null]);
    // No table and no Legend table button, at a tall or a short height.
    expect(within(list).queryByRole('table')).toBeNull();
    expect(within(list).queryByRole('button', { name: 'Legend table' })).toBeNull();
    act(() => {
      resizeOf(stackOf('Memory'), 1000, 156);
    });
    await waitFor(() => {
      expect(panelOf('Memory').querySelector('[data-panel-legend="compact"]')).toBeNull();
    });
    expect(panelOf('Memory').querySelector('[data-panel-legend="list"]')).not.toBeNull();
  });

  it('right list without values', async () => {
    await openWith(
      withVis({ kind: 'line', legend: { mode: 'list', placement: 'right', value: 'none' } }),
    );
    const list = await listOf();
    expect(stackOf('Memory')).toHaveAttribute('data-legend-placement', 'right');
    expect(list.querySelectorAll('[data-legend-item]')).toHaveLength(3);
    expect(list.querySelector('[data-legend-value]')).toBeNull();
  });

  it('a list item isolates locally', async () => {
    const t = await openWith(withVis({ kind: 'line', legend: { mode: 'list' } }));
    const list = await listOf();
    const user = userEvent.setup();
    const a = within(list).getByRole('button', { name: /\{instance="a"\}/ });
    await user.click(a);
    expect(a).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => {
      expect(seriesCount(t, 'Memory')).toBe(1);
    });
    await user.click(a);
    await waitFor(() => {
      expect(seriesCount(t, 'Memory')).toBe(3);
    });
  });
});

describe('board stat tile (#64 Part B §4.4)', () => {
  const fmt = (x: number): string => formatValue(x, { kind: 'none' });
  const step = (state: Steps[number]['state'], value: number, label = '') => ({
    value,
    state,
    label,
  });
  it.each<[string, Vis['thresholds'] | undefined, number[], string | null, string | null, boolean]>(
    [
      ['S1', undefined, [1, 3, 1], null, null, false],
      [
        'S2',
        { direction: 'below', steps: [step('degraded', 1.5)] },
        [1, 3, 1],
        'degraded',
        `◉ ≤ ${fmt(1.5)}`,
        true,
      ],
      [
        'S3',
        { direction: 'above', steps: [step('watch', 1.5), step('failing', 4)] },
        [1, 3, 1],
        'ok',
        `◐ ≥ ${fmt(1.5)}`,
        false,
      ],
      [
        'S4',
        { direction: 'above', steps: [step('watch', 1.5, 'Warm')] },
        [NaN, NaN, NaN],
        'unknown',
        '◐ Warm',
        false,
      ],
    ],
  )('stat chip and threshold text %s', async (_id, thresholds, values, chip, text, crossed) => {
    const vis: Vis = thresholds === undefined ? { kind: 'stat' } : { kind: 'stat', thresholds };
    await openWith(
      { ...panel('p-2', 'Ratio', 'node_memory_free_bytes', 'stat'), vis },
      range([ser(1, { instance: 'a' }, values)]),
    );
    const p = panelOf('Ratio');
    const chipEl = p.querySelector<HTMLElement>('[data-stat-chip]');
    const textEl = p.querySelector<HTMLElement>('[data-stat-threshold]');
    if (chip === null) {
      expect(chipEl).toBeNull();
      expect(textEl).toBeNull();
      return;
    }
    expect(chipEl).toHaveAttribute('data-state', chip);
    // unit:stat-tag (#282 Part 2a §4.4): the chip is a tag in the panel header, after the title.
    const titles = p.querySelector('h3')?.parentElement;
    expect(chipEl !== null && titles?.contains(chipEl) === true, 'chip in the header').toBe(true);
    expect(chipEl?.closest('[data-stat-stack]') ?? null).toBeNull();
    expect(textEl?.textContent).toBe(text);
    expect(textEl?.hasAttribute('data-crossed')).toBe(crossed);
  });
});

// #421 (T28-003, ADR-0071): the legend table and the compact legend in each series' field format;
// a missing value reads the field's no-value text, else '—'.
describe('board legend field formats', () => {
  const R: RangeResult = range([
    ser(1, { instance: 'a' }, [1e9, 1.25e9, 1.25e9]),
    ser(2, { instance: 'b' }, [NaN, NaN, NaN]),
    ser(3, { instance: 'c' }, [NaN, NaN, NaN]),
  ]);
  const vis: Vis = {
    kind: 'line',
    unit: { id: 'bytes' },
    legendFormat: '{{instance}}',
    fields: {
      overrides: [
        { match: { by: 'name', name: 'a' }, set: { unit: { id: 'bits' }, decimals: 2 } },
        { match: { by: 'name', name: 'b' }, set: { noValue: 'n/a' } },
      ],
    },
  };
  const cells = (table: HTMLElement): string[][] =>
    within(table)
      .getAllByRole('row')
      .slice(1)
      .map((r) =>
        within(r)
          .getAllByRole('cell')
          .slice(1)
          .map((c) => c.textContent.trim()),
      );

  it('table and compact items', async () => {
    await openWith(withVis(vis, [0, 0, 6, 4]), R);
    act(() => {
      resizeOf(stackOf('Memory'), 1000, 240);
    });
    const legend = await waitFor(() => {
      const el = panelOf('Memory').querySelector<HTMLElement>('[data-panel-legend="table"]');
      expect(el, 'no legend').not.toBeNull();
      if (el === null) throw new Error('no legend');
      return el;
    });
    const byName: Record<string, string[]> = Object.fromEntries(
      cells(within(legend).getByRole('table')).map((r): [string, string[]] => [
        r[0] ?? '',
        r.slice(1),
      ]),
    );
    expect(byName).toEqual({
      a: ['1.17 Gb', '1.25 Gb', '1.25 Gb'],
      b: ['n/a', 'n/a', 'n/a'],
      c: ['—', '—', '—'],
    });
    act(() => {
      resizeOf(stackOf('Memory'), 1000, 156);
    });
    const compact = await waitFor(() => {
      const el = panelOf('Memory').querySelector<HTMLElement>('[data-panel-legend="compact"]');
      expect(el, 'no compact legend').not.toBeNull();
      if (el === null) throw new Error('no compact legend');
      return el;
    });
    const values = [...compact.querySelectorAll('[data-legend-value]')].map((e) =>
      e.textContent.trim(),
    );
    expect(values.sort()).toEqual(['1.25 Gb', 'n/a', '—'].sort());
  });
});
