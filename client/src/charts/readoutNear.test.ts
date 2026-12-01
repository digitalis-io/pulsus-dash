/**
 * unit:tooltip-near-3d (owner decision 2026-11-30): in 3D the tooltip sits beside the pointer,
 * `NEAR_OFFSET` down and right, flipped left or above near the modal's edges, never leaving it and
 * never over the pointer's point; it lists the hovered lane, then the nearest few by value.
 */
import { describe, expect, it } from 'vitest';
import type { HoverRow } from '../engine/api';
import { NEAR_LANES, nearestLanes } from './chartText';
import { NEAR_OFFSET, placeNear } from './readout';

const BOUNDS = { x: 100, y: 50, width: 1000, height: 600 };
const CARD = { width: 200, height: 120 };
const place = (x: number, y: number) =>
  placeNear({ bounds: BOUNDS, card: CARD, cursorX: x, cursorY: y, gap: 8 });
const covers = (p: { x: number; y: number }, x: number, y: number): boolean =>
  x >= p.x && x <= p.x + CARD.width && y >= p.y && y <= p.y + CARD.height;

describe('unit:tooltip-near-3d', () => {
  it('sits down and right of the pointer', () => {
    const p = place(400, 300);
    expect(p).toEqual({ x: 400 + NEAR_OFFSET, y: 300 + NEAR_OFFSET, side: 'right' });
    expect(covers(p, 400, 300)).toBe(false);
  });

  it('flips left near the right edge and above near the bottom, inside the modal', () => {
    const r = place(1050, 300);
    expect(r.x).toBe(1050 - NEAR_OFFSET - CARD.width);
    expect(r.side).toBe('left');
    const b = place(400, 620);
    expect(b.y).toBe(620 - NEAR_OFFSET - CARD.height);
    const c = place(1090, 640);
    expect(c.x + CARD.width).toBeLessThanOrEqual(BOUNDS.x + BOUNDS.width - 8);
    expect(c.y + CARD.height).toBeLessThanOrEqual(BOUNDS.y + BOUNDS.height - 8);
    for (const p of [r, b, c])
      expect(
        covers(p, p === r ? 1050 : p === b ? 400 : 1090, p === r ? 300 : p === b ? 620 : 640),
      ).toBe(false);
  });

  it('lists the hovered lane, then the nearest five by value, and how many more', () => {
    const rows: HoverRow[] = Array.from({ length: 12 }, (_, i) => ({
      key: `k${String(i)}`,
      name: `lane ${String(i)}`,
      colourIndex: i % 8,
      value: i * 10,
    }));
    const n = nearestLanes(rows, 'k6');
    expect(n?.lane.key).toBe('k6');
    expect(n?.near.map((r) => r.key)).toEqual(['k8', 'k7', 'k5', 'k4', 'k3']);
    expect(n?.near.length).toBe(NEAR_LANES);
    expect(n?.more).toBe(6);
    expect(nearestLanes(rows, 'none')).toBeNull();
  });
});
