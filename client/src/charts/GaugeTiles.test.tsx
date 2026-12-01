/**
 * `unit:gauge-tiles-dom` (#431; T22-034, T22-010): the tile layer over a gauge or bullet: each
 * button's name with the target, the Inspector's `mark` target of kind `gauge` or `bullet` with the
 * target and scale, Shift+arrows brushing tiles, Esc clearing, and the readout's target lines.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { EMPTY_COVERAGE, type StatTile } from '../data/frames';
import type { BulletSpec, GaugeSpec } from '../engine/api';
import { StatTiles, tileLines, tileTarget } from './StatTiles';

const k = (n: number): string => n.toString(16).padStart(16, '0');
const tile = (n: number, name: string, value: number, o: Partial<StatTile> = {}): StatTile => ({
  key: k(n),
  labels: { host: name },
  name,
  value,
  state: null,
  baseline: null,
  anomaly: null,
  spark: null,
  ...o,
});
const BULLET: BulletSpec = {
  kind: 'bullet',
  title: 'Throughput',
  unit: { kind: 'none' },
  scale: { min: 0, max: 100 },
  ranges: [],
  orientation: 'horizontal',
  target: 80,
};
const GAUGE: GaugeSpec = {
  kind: 'gauge',
  title: 'Disk',
  unit: { kind: 'percent' },
  scale: { min: 0, max: 100 },
  ranges: [],
  bands: true,
};
const W = { fromMs: 0, toMs: 3_600_000 };

function mount(spec: GaugeSpec | BulletSpec, tiles: readonly StatTile[]) {
  const onInspect = vi.fn();
  const onBrush = vi.fn();
  const onClear = vi.fn();
  render(
    <div>
      <StatTiles
        spec={spec}
        tiles={tiles}
        coverage={EMPTY_COVERAGE}
        size={{ x: 0, y: 0, width: 400, height: 300 }}
        hostRef={createRef()}
        selected={new Set()}
        window={W}
        onInspect={onInspect}
        onBrush={onBrush}
        onClear={onClear}
      />
    </div>,
  );
  return { onInspect, onBrush, onClear, buttons: screen.getAllByRole('button') };
}

describe('unit:gauge-tiles-dom', () => {
  it('a bullet tile’s name has its target and the vs-target text', () => {
    const { buttons } = mount(BULLET, [tile(1, 'api', 70, { state: 'watch' }), tile(2, 'web', 90)]);
    expect(buttons[0]).toHaveAccessibleName('api: 70, Watch, target 80, ▼ 12.5 % vs target');
    expect(buttons[1]).toHaveAccessibleName('web: 90, target 80, ▲ 12.5 % vs target');
  });

  it('a click or Enter inspects a mark of the kind, with the target and the scale', () => {
    const { onInspect, buttons } = mount(BULLET, [tile(1, 'api', 70), tile(2, 'web', 90)]);
    fireEvent.click(buttons[1] as HTMLElement);
    const target = onInspect.mock.calls[0]?.[0] as ReturnType<typeof tileTarget>;
    expect(target.target).toMatchObject({
      kind: 'bullet',
      target: 80,
      scale: { min: 0, max: 100 },
      mark: { key: k(2), name: 'web', value: 90 },
    });
    const g = tileTarget(tile(3, 'db', 40), GAUGE, W);
    expect(g.target).toMatchObject({ kind: 'gauge', target: null, scale: { min: 0, max: 100 } });
  });

  it('Shift+arrows brush tiles from the focused one; Esc clears', () => {
    const { onBrush, onClear, buttons } = mount(GAUGE, [
      tile(1, 'a', 1),
      tile(2, 'b', 2),
      tile(3, 'c', 3),
      tile(4, 'd', 4),
    ]);
    const first = buttons[0] as HTMLElement;
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight', shiftKey: true });
    expect(onBrush).toHaveBeenLastCalledWith([k(1), k(2)]);
    fireEvent.keyDown(buttons[1] as HTMLElement, { key: 'ArrowRight', shiftKey: true });
    expect(onBrush).toHaveBeenLastCalledWith([k(1), k(2), k(3)]);
    fireEvent.keyDown(buttons[2] as HTMLElement, { key: 'Escape' });
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('the readout lists the value, the state, the target and vs target', () => {
    const lines = tileLines(BULLET, tile(1, 'api', 70, { state: 'watch' }), EMPTY_COVERAGE);
    expect(lines).toEqual(['api', '70', '◐ Watch', 'target 80', '▼ 12.5 % vs target']);
  });

  it('the group says the crosshair does not apply: values are reduced over the window', () => {
    mount(GAUGE, [tile(1, 'a', 1), tile(2, 'b', 2)]);
    expect(screen.getByRole('group')).toHaveAccessibleDescription(/^Values are reduced over /);
  });
});
