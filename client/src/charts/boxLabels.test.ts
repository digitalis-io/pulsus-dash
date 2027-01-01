import { describe, expect, it } from 'vitest';
import { placeNames, stemOf, type NameBox } from './boxLabels';

const name = (o: Partial<NameBox> = {}): NameBox => ({
  w: 60,
  h: 16,
  keep: false,
  side: 'middle',
  ...o,
});

describe('the names of a scene of boxes', () => {
  it('stand at their side of their place', () => {
    const at = placeNames(
      [name(), name({ side: 'start' }), name({ side: 'end' }), name({ side: 'over' })],
      [
        [100, 50, 1],
        [100, 100, 1],
        [100, 150, 1],
        [100, 200, 1],
      ],
      400,
      300,
    );
    expect(at).toEqual([
      [70, 42],
      [100, 92],
      [40, 142],
      [70, 182],
    ]);
  });

  it('hide rather than touch one before them, the ones to keep first and always', () => {
    const at = placeNames(
      [name(), name(), name({ keep: true }), name({ keep: true }), name()],
      [
        [100, 50, 1],
        [300, 50, 1],
        [120, 52, 1],
        [125, 52, 1],
        [362, 50, 1],
      ],
      600,
      300,
    );
    expect(at.map((p) => p !== null)).toEqual([false, true, true, true, false]);
  });

  it('to keep step over one another, or under it where there is no room above', () => {
    const chip = name({ keep: true, side: 'over' });
    const at = (y: number) =>
      placeNames(
        [chip, chip, chip],
        [
          [100, y, 1],
          [120, y + 3, 1],
          [90, y + 1, 1],
        ],
        400,
        300,
      );
    // 16 px high and 2 px apart.
    expect(at(200).map((p) => p?.[1])).toEqual([182, 164, 146]);
    expect(at(26).map((p) => p?.[1])).toEqual([8, 26, 44]);
  });

  it('hide out of sight, beyond the canvas and before the first places; a kept one stays inside', () => {
    const at = placeNames(
      [name(), name(), name({ keep: true }), name({ keep: true }), name()],
      [
        [100, 50, 0],
        [-40, 50, 1],
        [2, 2, 1],
        [200, 100, 0],
      ],
      400,
      300,
    );
    expect(at).toEqual([null, null, [6, 6], [170, 92], null]);
  });

  it('a floor’s name stays inside, and gives way to what is there', () => {
    const at = placeNames(
      [
        name({ side: 'start' }),
        name({ side: 'end' }),
        name({ side: 'end' }),
        name({ side: 'end' }),
      ],
      [
        [0, 50, 1],
        [30, 150, 1],
        [30, 50, 1],
        [-2, 250, 1],
      ],
      400,
      300,
    );
    expect(at.slice(1)).toEqual([[6, 142], null, null]);
  });

  it('a name that had to move has a line to its box, one in its place none', () => {
    const chip = name({ keep: true, side: 'over' });
    expect(stemOf(chip, [70, 182], [100, 200])).toEqual({ x: 30, y: 0, h: 0 });
    expect(stemOf(chip, [70, 100], [100, 200])).toEqual({ x: 30, y: 16, h: 84 });
    expect(stemOf(chip, [70, 260], [100, 200])).toEqual({ x: 30, y: -60, h: 60 });
    expect(stemOf(chip, [6, 100], [2, 200]).x).toBe(1);
  });
});
