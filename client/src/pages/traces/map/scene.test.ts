/** `unit:map-scene` (ADR-0100, T23-047): the map standing: a floor for each column, no two boxes in one place, and lying exactly the 2D picture. */
import { describe, expect, it } from 'vitest';
import { boxesRefused } from '../../../engine/boxes';
import { madeCalls } from '../../../test/madeCalls';
import { mapOf } from './boxes';
import { columnsOf, placed } from './layout';
import { hanging, specOf, spotsOf, standingOf } from './scene';
import { nameOf, stateWords } from './words';

const by = { scope: 'resource', key: 'at' } as const;
const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`s${String(i)}`, {}]));
const lines = Object.fromEntries(
  Array.from({ length: 49 }, (_, i) => [`s0>s${String(i + 1)}`, {}]),
);

const sceneOf = (a: ReturnType<typeof madeCalls>, w = 1000, h = 600) => {
  const data = mapOf(a);
  const columns = columnsOf(data);
  const at = placed(columns, w, h);
  const standing = standingOf(columns, data.lines, at, w, 'dark');
  const spec = (pose: 'plan' | 'stand', sight = { x: 0, y: 0, w, h }) =>
    specOf(standing, {
      columns,
      at,
      sight,
      pose,
      title: 'map',
      nameOf: (b) => nameOf(b, by),
      stateOf: stateWords,
      bright: null,
      chosen: null,
    });
  return { data, columns, at, standing, spec };
};

describe('unit:map-scene', () => {
  it('the engine takes it, with one box and one floor too, and with calls of every kind', () => {
    for (const s of [
      sceneOf(madeCalls({ a: {} }, {})),
      sceneOf(madeCalls(many, lines)),
      sceneOf(
        madeCalls(
          { a: {}, b: { tier: 1 }, c: { tier: 1 }, lone: { tier: null } },
          { 'a>b': {}, 'b>c': {}, 'b>a': { rate: null }, 'a>a': {} },
        ),
      ),
    ])
      expect(boxesRefused(s.spec('stand'), s.standing.frame)).toBeNull();
  });

  it('lying, each box is where the 2D picture has it, to the px, also where that was scrolled', () => {
    const { at, standing, spec } = sceneOf(madeCalls(many, lines), 500, 300);
    const { span } = spec('plan', { x: 40, y: 700, w: 500, h: 300 });
    const px = (v: number, lo: number, hi: number, size: number) => ((v - lo) / (hi - lo)) * size;
    standing.keys.forEach((key, i) => {
      const r = at.rects.get(key);
      const [x = 0, z = 0, w = 0, d = 0] = standing.frame.box.subarray(6 * i, 6 * i + 4);
      expect(px(x, span.x0, span.x1, 500)).toBeCloseTo((r?.x ?? NaN) - 40, 2);
      expect(px(z, span.z0, span.z1, 300)).toBeCloseTo((r?.y ?? NaN) - 700, 2);
      expect(px(x + w, span.x0, span.x1, 500)).toBeCloseTo((r?.x ?? 0) + (r?.w ?? NaN) - 40, 2);
      expect(px(z + d, span.z0, span.z1, 300)).toBeCloseTo((r?.y ?? 0) + (r?.h ?? NaN) - 700, 2);
    });
  });

  it('standing, the entry is on top, and no two boxes touch', () => {
    const { columns, standing } = sceneOf(madeCalls(many, lines));
    expect(standing.floors.map((f) => f.name)).toEqual(['Entry', '1 call in']);
    expect(standing.floors[0]?.y).toBeGreaterThan(standing.floors[1]?.y ?? Infinity);
    const s = [...spotsOf(columns).values()];
    expect(s).toHaveLength(50);
    s.forEach((a, i) => {
      for (const b of s.slice(i + 1))
        expect(a.y !== b.y || Math.abs(a.x - b.x) >= 3 || Math.abs(a.z - b.z) >= 1.25).toBe(true);
    });
  });

  it('calls leave at the bottom and come in at the top; those that go back the other way round', () => {
    const [top, low] = [
      { x: 0, y: 2.9, z: 0 },
      { x: 4, y: 0, z: 1 },
    ];
    const down = hanging(top, low);
    expect([down[0], down[3]]).toEqual([
      [0, 2.9, 0],
      [4, 0.42, 1],
    ]);
    const up = hanging(low, top);
    expect([up[0], up[3]]).toEqual([
      [4, 0.42, 1],
      [0, 2.9, 0],
    ]);
    expect(hanging(top, top)[0]).not.toEqual(hanging(top, top)[3]);
  });

  it('what needs a look keeps its name with what is wrong; what is looked at is told by id', () => {
    const { standing, columns, at } = sceneOf(
      madeCalls({ a: {}, b: { failed: 0.5 } }, { 'a>b': {} }),
    );
    const spec = specOf(standing, {
      columns,
      at,
      sight: { x: 0, y: 0, w: 1000, h: 600 },
      pose: 'stand',
      title: 'map',
      nameOf: (b) => nameOf(b, by),
      stateOf: stateWords,
      bright: new Set(['= string b']),
      chosen: '= string b',
    });
    expect(spec.labels.map((l) => [l.text, l.sub, l.keep])).toEqual([
      ['a', undefined, false],
      ['b', '50 % failed', true],
    ]);
    expect([spec.focus, spec.selected]).toEqual([[1], 1]);
  });
});
