/**
 * `unit:gauge-tiles` (#431; T22-032, T22-033, ADR-0057): the tile rectangles shared by every engine
 * and the DOM tile buttons (gauges on the stat's ⌈√n⌉ grid, bullets one per row or column, wrapping
 * when they do not fit), the arc's stroke and geometry, and the small-tile rule.
 */
import { describe, expect, it } from 'vitest';
import { statGrid } from './statLayout';
import {
  arcGeometry,
  arcStroke,
  BULLET_MIN_ROW,
  bulletGrid,
  GAUGE_START,
  GAUGE_SWEEP,
  MIN_ARC_TILE,
  MIN_INNER,
  valueAngle,
} from './gaugeTiles';

const rect = (width: number, height: number) => ({ x: 0, y: 0, width, height });

describe('unit:gauge-tiles arc (T22-032)', () => {
  it('a 240° arc open at the bottom, from min on the left to max on the right', () => {
    expect(GAUGE_SWEEP).toBeCloseTo((4 * Math.PI) / 3);
    expect(GAUGE_START).toBeCloseTo((5 * Math.PI) / 6);
    const g = arcGeometry(rect(300, 200), { named: false, ring: true });
    if (g === null) throw new Error('no arc');
    expect(valueAngle(g, { min: 0, max: 100 }, 0)).toBeCloseTo(GAUGE_START);
    expect(valueAngle(g, { min: 0, max: 100 }, 100)).toBeCloseTo(GAUGE_START + GAUGE_SWEEP);
    // Outside the scale the arc fills to its end.
    expect(valueAngle(g, { min: 0, max: 100 }, 140)).toBeCloseTo(GAUGE_START + GAUGE_SWEEP);
    expect(valueAngle(g, { min: 0, max: 100 }, -5)).toBeCloseTo(GAUGE_START);
    // It fits the tile: the ring's outer edge inside, centred across.
    expect(g.cx).toBeCloseTo(150);
    expect(g.radius + g.stroke / 2 + 6).toBeLessThanOrEqual(150);
  });

  it('the stroke is 10 % of the smaller side, 6 to 30 px', () => {
    expect(arcStroke(rect(300, 200))).toBe(20);
    expect(arcStroke(rect(400, 100))).toBe(10);
    expect(arcStroke(rect(64, 64))).toBe(6);
    expect(arcStroke(rect(40, 300))).toBe(6);
    expect(arcStroke(rect(1000, 800))).toBe(30);
  });

  it('no arc whose inside could not hold the value (an inner radius under 16 px)', () => {
    expect(MIN_INNER).toBe(16);
    // 300 × 64: an outer radius of 19 px leaves under 16 px inside.
    expect(arcGeometry(rect(300, 64), { named: false, ring: true })).toBeNull();
    const g = arcGeometry(rect(300, 200), { named: false, ring: true });
    expect(g === null ? 0 : g.radius - g.stroke / 2).toBeGreaterThanOrEqual(MIN_INNER);
  });

  it('below 64 × 64 px there is no arc', () => {
    expect(MIN_ARC_TILE).toBe(64);
    expect(arcGeometry(rect(63, 200), { named: false, ring: false })).toBeNull();
    expect(arcGeometry(rect(200, 63), { named: false, ring: false })).toBeNull();
    // 64 × 64 leaves under 16 px inside the arc; 64 × 96 holds it.
    expect(arcGeometry(rect(64, 64), { named: false, ring: false })).toBeNull();
    expect(arcGeometry(rect(64, 96), { named: false, ring: false })).not.toBeNull();
  });
});

describe('unit:gauge-tiles bullets (T22-033)', () => {
  it('one bullet fills the frame; a few stack one per row, or stand one per column', () => {
    expect(bulletGrid(1, 400, 120, 'horizontal')).toEqual([rect(400, 120)]);
    const rows = bulletGrid(3, 400, 300, 'horizontal');
    expect(rows.map((r) => r.x)).toEqual([0, 0, 0]);
    expect(rows.every((r) => r.width === 400)).toBe(true);
    expect(rows[1]?.y).toBeGreaterThan(rows[0]?.y ?? 0);
    const cols = bulletGrid(3, 300, 400, 'vertical');
    expect(cols.map((r) => r.y)).toEqual([0, 0, 0]);
    expect(cols.every((r) => r.height === 400)).toBe(true);
  });

  it('64 rows that do not fit wrap into columns, each at least the minimum row, in reading order', () => {
    const r = bulletGrid(64, 400, 300, 'horizontal');
    expect(r).toHaveLength(64);
    expect(r.every((x) => x.height >= BULLET_MIN_ROW && x.y + x.height <= 300)).toBe(true);
    expect(r.every((x) => x.x + x.width <= 400)).toBe(true);
    // Reading order: the second tile is right of the first.
    expect(r[1]?.x).toBeGreaterThan(r[0]?.x ?? 0);
  });

  it('gauges lay out as the stat grid', () => {
    expect(statGrid(5, 600, 300)).toHaveLength(5);
  });
});
