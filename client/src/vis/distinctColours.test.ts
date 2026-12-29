/** `unit:pie-colours` (T22-004): two marks of one chart never share a colour while the palette lasts. */
import { describe, expect, it } from 'vitest';
import type { CategoryRow, State } from '../data/frames';
import { seriesColourIndex } from '../engine/canvas2d/seriesColour';
import { withDistinct } from './distinctColours';

/** A part whose own colour is `own` (the low three bits of its key's last digit). */
const part = (
  id: number,
  own: number,
  o: { value?: number; labels?: Record<string, string>; state?: State } = {},
): CategoryRow => ({
  key: `${id.toString(16).padStart(15, '0')}${String(own)}`,
  labels: o.labels ?? { ns: String(id) },
  name: String(id),
  value: o.value ?? 1,
  state: o.state ?? null,
  baseline: null,
  anomaly: null,
  members: null,
});
const colours = (rows: readonly CategoryRow[]): Record<string, number> =>
  Object.fromEntries(withDistinct(rows).map((r) => [r.name, seriesColourIndex(r)]));

describe('unit:pie-colours', () => {
  it('a part keeps its own colour where it is free; only the clashing one moves', () => {
    expect(colours([part(1, 6), part(2, 6), part(3, 0)])).toEqual({ 1: 6, 2: 7, 3: 0 });
    // The next free one, past the end of the palette, over one that another part owns.
    expect(colours([part(1, 7), part(2, 7), part(3, 0)])).toEqual({ 1: 7, 2: 1, 3: 0 });
  });

  it('neither the values nor the order change a colour', () => {
    const rows = [part(1, 6), part(2, 6), part(3, 6), part(4, 7), part(5, 2), part(6, 2)];
    const want = colours(rows);
    expect(new Set(Object.values(want)).size).toBe(6);
    expect(colours([...rows].reverse())).toEqual(want);
    expect(colours(rows.map((r, i) => ({ ...r, value: 100 - i })))).toEqual(want);
  });

  it('a level keeps its colour, and another part gives way to it', () => {
    const rows = [part(1, 5), part(2, 0, { labels: { level: 'error' } })];
    expect(colours(rows)).toEqual({ 1: 6, 2: 5 });
    const both = ['error', 'fatal'].map((level, i) => part(i, i, { labels: { level } }));
    expect(colours(both)).toEqual({ 0: 5, 1: 5 });
  });

  it('a part in its state colour keeps its place, so a value that crosses a step recolours no other part', () => {
    const other = (state?: State) =>
      seriesColourIndex(
        withDistinct([part(1, 6, state && { state }), part(2, 6)])[1] ?? part(2, 6),
      );
    expect(other('failing')).toBe(other());
    expect(other()).toBe(7);
  });

  it('eight parts take the eight colours; past them a part has its own again', () => {
    const rows = Array.from({ length: 9 }, (_, i) => part(i, 3));
    const all = Object.values(colours(rows));
    expect(new Set(all.slice(0, 8)).size).toBe(8);
    expect(all[8]).toBe(3);
  });
});
