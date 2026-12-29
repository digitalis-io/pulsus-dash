/**
 * `unit:stat-tiles-dom` (#174, T22 §4.3, T22-010, T22-012): the tile buttons' names, delta, keys,
 * the Inspector target and the readout lines.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { COMPLETE } from '../dev/categorySynth';
import { EMPTY_COVERAGE, type StatTile } from '../data/frames';
import type { StatSpec } from '../engine/api';
import { StatTiles, tileLines, tileTarget } from './StatTiles';

const k = (n: number): string => n.toString(16).padStart(16, '0');
const tile = (n: number, name: string, value: number, o: Partial<StatTile> = {}): StatTile => ({
  key: k(n),
  labels: { service: name },
  name,
  value,
  state: null,
  baseline: null,
  anomaly: null,
  spark: null,
  ...o,
});
const SPEC: StatSpec = {
  kind: 'stat',
  title: 'Rate',
  unit: { kind: 'suffix', suffix: '/s' },
  baselineOffset: '1d',
};
const W = { fromMs: 0, toMs: 3_600_000 };

function mount(tiles: readonly StatTile[]) {
  const onInspect = vi.fn();
  render(
    <div>
      <StatTiles
        spec={SPEC}
        tiles={tiles}
        coverage={{ ...EMPTY_COVERAGE, baseline: COMPLETE }}
        size={{ x: 0, y: 0, width: 400, height: 200 }}
        hostRef={createRef()}
        selected={new Set()}
        window={W}
        onInspect={onInspect}
      />
    </div>,
  );
  return { onInspect, buttons: screen.getAllByRole('button') };
}

describe('unit:stat-tiles-dom', () => {
  it('names each tile by name, value, state and delta; one tab stop', () => {
    const { buttons } = mount([
      tile(1, 'api', 120, { baseline: 100, state: 'failing' }),
      tile(2, 'web', 50),
    ]);
    expect(buttons[0]).toHaveAccessibleName('api: 120 /s, Failing, ▲ 20 %');
    expect(buttons[0]).toHaveAttribute('data-delta', '▲ 20 %');
    expect(buttons[1]).toHaveAccessibleName('web: 50 /s');
    expect(buttons[1]).not.toHaveAttribute('data-delta');
    expect(buttons.map((b) => b.tabIndex)).toEqual([0, -1]);
    expect(screen.getByRole('group')).toHaveAccessibleName('Rate: 2 tiles');
  });

  it('arrows, Home and End move the focus in reading order; Enter inspects', () => {
    const { buttons, onInspect } = mount([tile(1, 'a', 3), tile(2, 'b', 2), tile(3, 'c', 1)]);
    buttons[0]?.focus();
    fireEvent.keyDown(buttons[0] as HTMLElement, { key: 'ArrowRight' });
    expect(buttons[1]).toHaveFocus();
    fireEvent.keyDown(buttons[1] as HTMLElement, { key: 'End' });
    expect(buttons[2]).toHaveFocus();
    fireEvent.keyDown(buttons[2] as HTMLElement, { key: 'Home' });
    expect(buttons[0]).toHaveFocus();
    fireEvent.click(buttons[0] as HTMLElement, { detail: 0 });
    expect(onInspect).toHaveBeenCalledWith(
      tileTarget(tile(1, 'a', 3), SPEC, W),
      'keyboard',
      buttons[0],
    );
  });

  it('a wall: each cell a button of its own, named, inspected and read as a tile', () => {
    const all = Array.from({ length: 102 }, (_, i) =>
      tile(i + 1, `host-${String(i)}`, i, i === 40 ? { state: 'failing' } : {}),
    );
    const onInspect = vi.fn();
    render(
      <div>
        <StatTiles
          spec={{ kind: 'stat', title: 'Up', unit: { kind: 'none' } }}
          tiles={all}
          coverage={EMPTY_COVERAGE}
          size={{ x: 0, y: 0, width: 195, height: 57 }}
          hostRef={createRef()}
          selected={new Set()}
          window={W}
          onInspect={onInspect}
        />
      </div>,
    );
    expect(screen.getByRole('group')).toHaveAttribute('data-stat-tiles', 'wall');
    const cells = screen.getAllByRole('button');
    expect(cells).toHaveLength(102);
    const bad = screen.getByRole('button', { name: 'host-40: 40, Failing' });
    fireEvent.pointerEnter(bad);
    const tip = document.querySelector('[data-stat-tooltip]');
    expect([...(tip?.children ?? [])].map((x) => x.textContent)).toEqual([
      'host-40',
      '40',
      '■ Failing',
    ]);
    fireEvent.click(bad, { detail: 1 });
    expect(onInspect).toHaveBeenCalledTimes(1);
    bad.focus();
    fireEvent.keyDown(bad, { key: 'ArrowRight' });
    expect(cells[41]).toHaveFocus();
  });

  it('the target is a stat mark reduced over the window', () => {
    expect(tileTarget(tile(1, '', 9, { state: 'watch' }), SPEC, W)).toEqual({
      type: 'mark',
      target: {
        panelId: null,
        kind: 'stat',
        title: 'Rate',
        mark: {
          key: k(1),
          labels: { service: '' },
          name: 'Rate',
          value: 9,
          state: 'watch',
          baseline: null,
          anomaly: null,
        },
        members: null,
        unit: SPEC.unit,
        window: W,
        query: null,
      },
    });
  });

  it('the readout: the baseline a day before, or why there is no delta', () => {
    const cov = { ...EMPTY_COVERAGE, baseline: COMPLETE };
    expect(tileLines(SPEC, tile(1, 'api', 120, { baseline: 100 }), cov)).toEqual([
      'api',
      '120 /s',
      '▲ 20 %',
      '100 /s 1 d ago',
    ]);
    expect(tileLines(SPEC, tile(1, 'api', 120, { baseline: 0 }), cov)).toEqual([
      'api',
      '120 /s',
      'No delta: the baseline is 0',
    ]);
    // The comparison is still out (#828).
    expect(tileLines({ ...SPEC, comparison: 'out' }, tile(1, 'api', 120), cov)).toEqual([
      'api',
      '120 /s',
      'Comparing with 1 d ago…',
    ]);
    // It failed: the panel's note says so.
    expect(tileLines({ ...SPEC, comparison: 'failed' }, tile(1, 'api', 120), cov)).toEqual([
      'api',
      '120 /s',
    ]);
    const plain: StatSpec = { kind: 'stat', title: 'Rate', unit: SPEC.unit };
    expect(tileLines(plain, tile(1, 'api', 120), cov)).toEqual(['api', '120 /s']);
  });
});

// #421 (T28-003, T28-006, ADR-0071): each tile in its field's format; a missing value reads the
// field's no-value text; a renamed scalar tile reads its display name; the Inspector target takes
// the field's unit.
describe('unit:field-config stat tiles', () => {
  const BITS = { kind: 'bits', prefix: 'si' } as const;
  const FIELDS: StatSpec = {
    kind: 'stat',
    title: SPEC.title,
    unit: SPEC.unit,
    fieldFormat: {
      [k(1)]: { unit: BITS, decimals: 2, noValue: null },
      [k(2)]: { unit: SPEC.unit, decimals: null, noValue: 'n/a' },
    },
  };
  function mountWith(spec: StatSpec, tiles: readonly StatTile[]) {
    render(
      <div>
        <StatTiles
          spec={spec}
          tiles={tiles}
          coverage={{ ...EMPTY_COVERAGE, baseline: COMPLETE }}
          size={{ x: 0, y: 0, width: 400, height: 200 }}
          hostRef={createRef()}
          selected={new Set()}
          window={W}
          onInspect={vi.fn()}
        />
      </div>,
    );
    return screen.getAllByRole('button');
  }

  it('buttons, readout and target per field', () => {
    const tiles = [tile(1, 'k', 1.25e9), tile(2, 'j', NaN), tile(3, 'm', 5)];
    const buttons = mountWith(FIELDS, tiles);
    expect(buttons[0]).toHaveAccessibleName('k: 1.25 Gb');
    expect(buttons[1]).toHaveAccessibleName('j: n/a');
    expect(buttons[2]).toHaveAccessibleName('m: 5 /s');
    expect(tileLines(FIELDS, tiles[1] as StatTile, null)).toEqual(['j', 'n/a']);
    const target = tileTarget(tiles[0] as StatTile, FIELDS, W);
    expect(target.target.unit).toEqual(BITS);
  });

  it('a renamed scalar tile', () => {
    const scalar = tile(0, 'Total', 7);
    expect(tileLines(SPEC, scalar, null)[0]).toBe('Total');
    const buttons = mountWith(SPEC, [scalar, tile(4, 'b', 1)]);
    expect(buttons[0]).toHaveAccessibleName(/^Total: 7/);
  });
});
