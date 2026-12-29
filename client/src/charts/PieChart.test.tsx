/**
 * `unit:pie-chart` (#175, T22 §4.3, T22-007, T22-010): `<PieChart>` fits its square area, lists
 * every wedge in the legend (the aggregate's members as their own buttons), picks a wedge from its
 * listbox keys and a member from the legend, and shows the caller's notice.
 */
import { act, fireEvent, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { instant, PIE_SIX, PIE_SMALL } from '../test/categoryFixtures';
import { renderChart } from '../test/chartFrameKit';
import { fakeEngine } from '../test/fakeEngine';
import { installResizeObserver, resizeOf } from '../test/fakeResizeObserver';
import type { ExploreResult } from '../vis/autovis';
import { OTHER_PIE_KEY, piePlan, type PieModel } from '../vis/pie';
import { PieChart } from './PieChart';

beforeEach(() => {
  installResizeObserver();
});

function model(): PieModel {
  const p = piePlan(instant(PIE_SMALL) as Exclude<ExploreResult, { kind: 'string' }>, {
    title: 'Versions',
    unit: { kind: 'none' },
    options: undefined,
    thresholds: null,
    legendFormat: null,
  });
  if (p.kind !== 'pie') throw new Error('not a pie');
  return p.model;
}

function mount() {
  const onPick = vi.fn();
  renderChart(
    fakeEngine(),
    <PieChart model={model()} title="Versions" onNarrow={vi.fn()} onPick={onPick} notice="note" />,
  );
  const area = document.querySelector('[data-pie-area]');
  if (area === null) throw new Error('no area');
  act(() => {
    resizeOf(area, 136, 136);
  });
  return { onPick };
}

describe('unit:pie-chart', () => {
  it('the legend lists the wedges and the aggregate’s members', () => {
    mount();
    const legend = screen.getByRole('list', { name: 'Versions: legend' });
    const keys = [...legend.querySelectorAll('[data-legend-key]')].map((b) =>
      b.getAttribute('data-legend-key'),
    );
    expect(keys.at(-1)).toBe(OTHER_PIE_KEY);
    expect(keys).toHaveLength(3);
    const members = [...legend.querySelectorAll('[data-member-key]')].map((b) => b.textContent);
    expect(members).toEqual(['2.38', '2.39', '2.40', '2.41']);
    expect(screen.getByText('note')).toHaveAttribute('data-pie-notice');
  });

  it('listbox keys move the focus wedge and Enter picks it; a member button picks the member', () => {
    const { onPick } = mount();
    const list = screen.getByRole('listbox');
    act(() => {
      list.focus();
    });
    fireEvent.keyDown(list, { key: 'End' });
    expect(list.getAttribute('aria-activedescendant')).toMatch(/-2$/);
    expect(
      document.querySelector('[data-wedge-key][data-focus]')?.getAttribute('data-wedge-key'),
    ).toBe(OTHER_PIE_KEY);
    fireEvent.keyDown(list, { key: 'Enter' });
    expect(onPick.mock.calls.at(-1)?.[0]).toEqual({
      keys: [OTHER_PIE_KEY],
      gesture: 'click',
      source: 'keyboard',
    });
    expect(onPick.mock.calls.at(-1)?.[2]).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: '2.40' }));
    const picked = onPick.mock.calls.at(-1)?.[0] as { keys: string[] };
    expect(model().all.find((r) => r.key === picked.keys[0])?.name).toBe('2.40');
  });
});

describe('unit:pie-chart lit wedge (T22 §4.2, the pie and donut finish)', () => {
  it('a legend entry lights its wedge: the rim stands out, the others recede; leaving clears', () => {
    mount();
    const legend = screen.getByRole('list', { name: 'Versions: legend' });
    const entry = legend.querySelector<HTMLElement>('[data-legend-key]');
    if (entry === null) throw new Error('no entry');
    const key = entry.getAttribute('data-legend-key');
    fireEvent.pointerEnter(entry);
    const svg = document.querySelector('[data-pie-hits]');
    expect(svg).toHaveAttribute('data-lit');
    expect(
      document.querySelector('[data-wedge-key][data-lit]')?.getAttribute('data-wedge-key'),
    ).toBe(key);
    expect(document.querySelectorAll('[data-pie-rim]')).toHaveLength(1);
    expect(entry.parentElement).toHaveAttribute('data-hot');
    fireEvent.pointerLeave(legend);
    expect(svg).not.toHaveAttribute('data-lit');
    expect(document.querySelectorAll('[data-pie-rim]')).toHaveLength(0);
  });

  it('a wedge under the pointer lights its legend entry', () => {
    mount();
    const wedge = document.querySelector<SVGPathElement>('[data-wedge-key]');
    if (wedge === null) throw new Error('no wedge');
    fireEvent.pointerEnter(wedge);
    const key = wedge.getAttribute('data-wedge-key') ?? '';
    const entry = document.querySelector(`[data-legend-key="${key}"]`);
    expect(entry?.parentElement).toHaveAttribute('data-hot');
  });

  it('the aggregate reads Other (members) on one line', () => {
    mount();
    const entry = document.querySelector(`[data-legend-key="${OTHER_PIE_KEY}"]`);
    expect(entry?.textContent).toContain('Other (2.38, 2.39, 2.40, 2.41)');
  });

  it('each entry holds its value and percent apart, for the legend grid', () => {
    mount();
    const legend = screen.getByRole('list', { name: 'Versions: legend' });
    const first = legend.querySelector('[data-legend-key]');
    const cells = [...(first?.children ?? [])].map((c) => c.textContent);
    expect(cells).toEqual(['', '2.36', '90', '90 %']);
  });
});

// #423 (T28-005): the names of a legend come before the long texts of value mappings.
describe('unit:pie-chart (mapped texts)', () => {
  const mapped = (text: string, value: number) => {
    const p = piePlan(
      instant([{ labels: { version: 'a' }, value }]) as Exclude<ExploreResult, { kind: 'string' }>,
      {
        title: 'Versions',
        unit: { kind: 'none' },
        options: undefined,
        thresholds: null,
        legendFormat: null,
        fields: {
          vis: {
            kind: 'pie',
            fields: { defaults: { mappings: [{ match: { kind: 'range', gte: 50 }, text }] } },
          },
          sources: { all: { ref: 'A', rateApplied: false }, byKey: new Map() },
        },
      },
    );
    if (p.kind !== 'pie') throw new Error('not a pie');
    renderChart(fakeEngine(), <PieChart model={p.model} title="Versions" onNarrow={vi.fn()} />);
    const area = document.querySelector('[data-pie-area]');
    if (area === null) throw new Error('no area');
    act(() => {
      resizeOf(area, 136, 136);
    });
    return document.querySelector('[data-long-texts]') !== null;
  };

  it.each([
    ['a long text', 'Overloaded: scale out', 90, true],
    [
      'a long text that no value has now: a refresh must not move the legend',
      'Overloaded: scale out',
      1,
      true,
    ],
    ['a short text', 'UP', 90, false],
  ])('%s', (_n, text, value, long) => {
    expect(mapped(text, value)).toBe(long);
  });
});

describe('unit:pie-chart (one thin wedge, review r1)', () => {
  it('the legend lists other (1) with its member as a button', () => {
    const p = piePlan(
      instant([
        { labels: { version: '2.50' }, value: 97 },
        { labels: { version: '2.51' }, value: 2.5 },
        { labels: { version: '2.52' }, value: 0.5 },
      ]) as Exclude<ExploreResult, { kind: 'string' }>,
      {
        title: 'Versions',
        unit: { kind: 'none' },
        options: undefined,
        thresholds: null,
        legendFormat: null,
      },
    );
    if (p.kind !== 'pie') throw new Error('not a pie');
    const onPick = vi.fn();
    renderChart(
      fakeEngine(),
      <PieChart model={p.model} title="Versions" onNarrow={vi.fn()} onPick={onPick} />,
    );
    const area = document.querySelector('[data-pie-area]');
    if (area === null) throw new Error('no area');
    act(() => {
      resizeOf(area, 136, 136);
    });
    const legend = screen.getByRole('list', { name: 'Versions: legend' });
    expect(legend.querySelector(`[data-legend-key="${OTHER_PIE_KEY}"]`)).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '2.52' }));
    const picked = onPick.mock.calls.at(-1)?.[0] as { keys: string[] };
    expect(p.model.all.find((r) => r.key === picked.keys[0])?.name).toBe('2.52');
  });
});

describe('unit:pie-chart (overflowing aggregate, review r3)', () => {
  it('the tooltip shows other (2) of [1e308, 1e308] as a lower bound, as the legend does', () => {
    const p = piePlan(
      instant([
        { labels: { v: 'a' }, value: 1e308 },
        { labels: { v: 'b' }, value: 1e308 },
      ]) as Exclude<ExploreResult, { kind: 'string' }>,
      {
        title: 'Big',
        unit: { kind: 'none' },
        options: undefined,
        thresholds: null,
        legendFormat: null,
      },
    );
    if (p.kind !== 'pie') throw new Error('not a pie');
    renderChart(
      fakeEngine(),
      <PieChart model={p.model} title="Big" onNarrow={vi.fn()} onPick={vi.fn()} />,
    );
    const area = document.querySelector('[data-pie-area]');
    if (area === null) throw new Error('no area');
    act(() => {
      resizeOf(area, 18, 18);
    });
    const wedge = document.querySelector(`[data-wedge-key="${OTHER_PIE_KEY}"]`);
    if (wedge === null) throw new Error('no aggregate wedge');
    fireEvent.pointerEnter(wedge);
    const value = document.querySelector('[data-mark-tooltip] [data-value]')?.textContent ?? '';
    expect(value.startsWith('≥ ')).toBe(true);
    const legend = screen.getByRole('list', { name: 'Big: legend' });
    expect(legend.textContent).toContain(value);
  });
});

describe('unit:pie-chart styles (T22-001)', () => {
  const paths = (style: string | undefined): string[] => {
    const p = piePlan(instant(PIE_SIX) as Exclude<ExploreResult, { kind: 'string' }>, {
      title: 'Versions',
      unit: { kind: 'none' },
      options: style === undefined ? undefined : ({ pieStyle: style } as never),
      thresholds: null,
      legendFormat: null,
    });
    if (p.kind !== 'pie') throw new Error('not a pie');
    const { unmount } = renderChart(
      fakeEngine(),
      <PieChart model={p.model} title="Versions" onNarrow={vi.fn()} />,
    );
    const area = document.querySelector('[data-pie-area]');
    if (area === null) throw new Error('no area');
    act(() => {
      resizeOf(area, 260, 260);
    });
    const out = [...document.querySelectorAll('[data-wedge-key]')].map(
      (e) => e.getAttribute('d') ?? '',
    );
    unmount();
    return out;
  };

  it('the areas follow the style, the tilted one too; the default is the dial’s', () => {
    expect(paths(undefined)).toEqual(paths('dial'));
    const all = ['clean', 'dial', 'raised', '3d'].map((s) => paths(s).join('|'));
    expect(new Set(all).size).toBe(4);
  });

  it('under forced colours every style has the level areas the plain drawing has', () => {
    const level = paths('clean');
    const real = globalThis.matchMedia;
    globalThis.matchMedia = ((q: string) => ({
      matches: q === '(forced-colors: active)',
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as never;
    try {
      expect(paths('raised')).toEqual(level);
      expect(paths('3d')).toEqual(level);
    } finally {
      globalThis.matchMedia = real;
    }
  });
});
