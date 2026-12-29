/**
 * How the tiles of a stat grid step down as the frame gets smaller (T22-004, #423): name and value, the value alone,
 * then a wall of cells that has every series, at any size. The rectangles come from the frame, the number of tiles
 * and the texts' lengths alone, so the same size always gives the same layout.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, StatSpec, StatTile, VisSpec } from '../api';
import { EMPTY_COVERAGE } from '../../data/frames';
import { harness, type Harness } from '../../test/engineHarness';
import { Canvas2DEngine } from './Canvas2DEngine';
import { themeColours } from './palette';
import { groundOf } from './statGround';
import { statGrid, statLayout } from './statLayout';

const key = (n: number): string => n.toString(16).padStart(16, '0');
const SPEC: StatSpec = { kind: 'stat', title: 'T', unit: { kind: 'none' }, graphMode: 'none' };
const tiles = (n: number, of: (i: number) => Partial<StatTile> = () => ({})): StatTile[] =>
  Array.from({ length: n }, (_, i) => ({
    key: key(i + 1),
    labels: { host: String(i) },
    name: `host-${String(i)}`,
    value: i % 90,
    state: 'ok',
    baseline: null,
    anomaly: null,
    spark: null,
    ...of(i),
  }));

/** The rectangles lie inside the frame, side by side, and none is empty. */
function tidy(
  rects: readonly { x: number; y: number; width: number; height: number }[],
  w: number,
  h: number,
) {
  for (const r of rects) {
    expect(r.width).toBeGreaterThan(0);
    expect(r.height).toBeGreaterThan(0);
    expect(r.x).toBeGreaterThanOrEqual(0);
    expect(r.y).toBeGreaterThanOrEqual(0);
    expect(r.x + r.width).toBeLessThanOrEqual(w);
    expect(r.y + r.height).toBeLessThanOrEqual(h);
  }
  const seen = new Set<string>();
  for (const r of rects) {
    const at = `${String(r.x)},${String(r.y)}`;
    expect(seen.has(at), at).toBe(false);
    seen.add(at);
  }
}

describe('unit:stat-steps', () => {
  it('tiles with room keep their ⌈√n⌉ columns', () => {
    for (const [n, w, h] of [
      [3, 300, 200],
      [6, 580, 240],
      [8, 640, 300],
      [30, 900, 500],
    ] as const) {
      const l = statLayout(SPEC, tiles(n), w, h);
      expect(l.step).toBe('tiles');
      expect(l.rects).toEqual(statGrid(n, w, h));
    }
  });

  it('eight in a wide, low panel stand in one row', () => {
    const l = statLayout(SPEC, tiles(8), 500, 57);
    expect(l.step).toBe('tiles');
    expect(new Set(l.rects.map((r) => r.y)).size).toBe(1);
    expect(Math.min(...l.rects.map((r) => r.width))).toBeGreaterThanOrEqual(56);
  });

  it('values too long for a row take more than one', () => {
    const long = { ...SPEC, unit: { kind: 'suffix', suffix: 'requests' } } as const;
    const l = statLayout(long, tiles(8), 500, 57);
    expect(l.step).toBe('tiles');
    expect(new Set(l.rects.map((r) => r.y)).size).toBe(2);
  });

  it('without room for a value every series is a cell of a wall, off the edges', () => {
    const l = statLayout(SPEC, tiles(102), 195, 57);
    expect(l.step).toBe('wall');
    expect(l.rects).toHaveLength(102);
    tidy(l.rects, 195, 57);
    for (const r of l.rects) {
      expect(r.x).toBeGreaterThanOrEqual(8);
      expect(r.x + r.width).toBeLessThanOrEqual(187);
      expect(Math.min(r.width, r.height)).toBeGreaterThanOrEqual(6);
      // One size for all.
      expect([r.width, r.height]).toEqual([l.rects[0]?.width, l.rects[0]?.height]);
    }
  });

  it('the wall has every series at any size, and the hover areas leave no gaps', () => {
    for (const n of [2, 3, 8, 30, 102, 400])
      for (const [w, h] of [
        [195, 57],
        [90, 40],
        [60, 24],
        [1200, 30],
        [40, 300],
      ] as const) {
        const l = statLayout(SPEC, tiles(n), w, h);
        expect(l.rects).toHaveLength(n);
        expect(l.hits).toHaveLength(n);
        tidy(l.rects, w, h);
        if (l.step === 'tiles') expect(l.hits).toEqual(l.rects);
        else {
          const [a, b] = l.hits;
          if (a !== undefined && b?.y === a.y) expect(b.x).toBe(a.x + a.width);
        }
      }
  });

  it('one row or one column, as asked, while its tiles have room for their values', () => {
    const at = (orientation: 'horizontal' | 'vertical', n: number, w: number, h: number) =>
      statLayout({ ...SPEC, orientation }, tiles(n), w, h);
    expect(at('horizontal', 5, 400, 200).rects).toEqual(statGrid(5, 400, 200, 'horizontal'));
    expect(at('vertical', 5, 400, 200).rects).toEqual(statGrid(5, 400, 200, 'vertical'));
    expect(at('vertical', 8, 500, 57).rects).toEqual(statLayout(SPEC, tiles(8), 500, 57).rects);
    expect(at('horizontal', 102, 195, 57).step).toBe('wall');
  });

  it('a refresh with other values of the same kind moves nothing', () => {
    const pct = { ...SPEC, unit: { kind: 'percent' } } as const;
    for (const n of [3, 8, 30, 102])
      for (let w = 90; w <= 620; w += 37)
        for (let h = 30; h <= 160; h += 13) {
          const of = (v: (i: number) => number) =>
            statLayout(
              pct,
              tiles(n, (i) => ({ value: v(i) })),
              w,
              h,
            );
          expect(of((i) => 90.4 + i / 100)).toEqual(of((i) => 9.87 + i / 100));
          // Nor does a new problem.
          expect(
            statLayout(
              pct,
              tiles(n, () => ({ state: 'failing' })),
              w,
              h,
            ).rects,
          ).toEqual(statLayout(pct, tiles(n), w, h).rects);
        }
  });
});

describe('unit:stat-wall', () => {
  function show(all: readonly StatTile[], w: number, h: number, more: Partial<StatSpec> = {}) {
    const x: Harness = harness(Canvas2DEngine);
    const spec: VisSpec = { ...SPEC, ...more };
    x.frame.setSpec(spec);
    const data: FrameData = {
      kind: 'stats',
      tiles: all,
      coverage: { ...EMPTY_COVERAGE, total: all.length, drawn: all.length },
    };
    x.frame.setData(data);
    x.frame.setTimeWindow({ fromMs: 0, toMs: 60_000 });
    x.frame.resize(w, h, 1);
    x.flush();
    return x;
  }
  const bad = (i: number): Partial<StatTile> => (i === 40 || i === 77 ? { state: 'failing' } : {});
  const c = themeColours('dark');
  /** The colours of the filled cells, one for each. */
  const cells = (x: Harness): string[] =>
    x
      .layer()
      .calls('fill')
      .map((o) => o.fillStyle);

  it('102 series in a small panel: a cell each, in the colour of its state, and no text', () => {
    const all = tiles(102, bad);
    const x = show(all, 195, 57);
    const found = cells(x);
    expect(found).toHaveLength(102);
    const red = groundOf(c, SPEC, all[40] as StatTile, false)?.colour;
    expect(found.filter((f) => f === red)).toHaveLength(2);
    expect(found[40]).toBe(red);
    expect(x.layer().calls('fillText')).toHaveLength(0);
    // A problem has a mark of its own, so that it isn't told by its colour alone.
    expect(x.layer().calls('fillRect').length).toBe(
      show(tiles(102), 195, 57).layer().calls('fillRect').length + 2,
    );
  });

  it('where the others have their value, a problem has it beside its glyph', () => {
    const all = tiles(102, (i) => ({
      value: 10 + (i % 80),
      ...(i < 9 ? { state: 'failing' } : {}),
    }));
    for (const [w, h] of [
      [530, 330],
      [760, 260],
      [530, 420],
    ] as const) {
      const x = show(all, w, h, { unit: { kind: 'percent' } });
      const texts = x
        .layer()
        .calls('fillText')
        .map((o) => String(o.args[0]));
      expect(texts.filter((t) => t === '■')).toHaveLength(9);
      expect(
        texts.filter((t) => /^\d+ ?%$/.test(t)),
        String(w),
      ).toHaveLength(102);
    }
  });

  it('under its name a problem keeps its value too, nearer to the edges', () => {
    // Tiles of 63 px: "12.4 d" and its glyph are 56 px at the harness's 7 px a character.
    const all = tiles(8, (i) => ({
      name: 'abcdefgh'.charAt(i).repeat(6),
      value: 10.4 + i,
      ...(i === 7 ? { state: 'watch' } : {}),
    }));
    const x = show(all, 536, 57, { unit: { kind: 'suffix', suffix: 'd' } });
    const texts = x.layer().calls('fillText');
    expect(texts.map((o) => o.args[0])).toEqual(expect.arrayContaining(['aaaaaa', '◐']));
    const last = texts.at(-1);
    expect(last?.args[0]).toMatch(/^17/);
    expect(Number(last?.args[1]) + 7 * String(last?.args[0]).length).toBeLessThanOrEqual(533);
  });

  it('cells with room have the glyph of a problem', () => {
    const x = show(
      tiles(24, (i) => (i === 6 ? { state: 'watch' } : {})),
      106,
      110,
    );
    expect(cells(x)).toHaveLength(24);
    expect(
      x
        .layer()
        .calls('fillText')
        .map((o) => o.args[0]),
    ).toEqual(['◐']);
  });

  it('every colour mode tells the problems', () => {
    for (const colourMode of ['value', 'background', 'none'] as const) {
      const found = cells(show(tiles(102, bad), 195, 57, { colourMode }));
      expect(found[40], colourMode).not.toBe(found[39]);
      expect(found[40], colourMode).toBe(found[77]);
    }
  });

  it('a series without a value is an empty cell', () => {
    const x = show(
      tiles(102, (i) => (i === 3 ? { value: NaN, state: null } : {})),
      195,
      57,
    );
    expect(cells(x)[3]).toBe(c.chip);
  });
});
