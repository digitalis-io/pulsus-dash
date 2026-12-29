/**
 * How the tiles of a stat grid step down as the frame gets smaller (T22-004, #423): name and value, the value alone,
 * then a wall of cells that has every series, at any size. The rectangles come from the frame, the number of tiles
 * and the texts' lengths alone, so the same size always gives the same layout.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, StatSpec, StatTile, VisSpec } from '../api';
import { EMPTY_COVERAGE } from '../../data/frames';
import type { Unit } from '../../i18n/format';
import { colour } from '../../styles/tokens';
import { harness, type Harness } from '../../test/engineHarness';
import { Canvas2DEngine } from './Canvas2DEngine';
import { themeColours } from './palette';
import { groundOf } from './statGround';
import { shorterValueTexts, smallValueText, statGrid, statLayout } from './statLayout';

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

/** The WCAG contrast of two `#RRGGBB` colours. */
function contrast(x: string, y: string): number {
  const lum = (hex: string): number => {
    const [r = 0, g = 0, b = 0] = [1, 3, 5].map((k) => {
      const v = parseInt(hex.slice(k, k + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [a, b] = [lum(x), lum(y)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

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

  /** Every step's layout over many sizes, for tiles whose values are `v`. */
  const everywhere = (spec: StatSpec, v: number, more: Partial<StatTile> = {}): string => {
    const out: unknown[] = [];
    for (const n of [3, 8, 30, 102])
      for (let w = 90; w <= 1000; w += 37)
        for (let h = 30; h <= 300; h += 17) {
          const l = statLayout(
            spec,
            tiles(n, () => ({ value: v, ...more })),
            w,
            h,
          );
          out.push([l.step, l.rects]);
        }
    return JSON.stringify(out);
  };

  it.each([
    ['percent', { kind: 'percent' }, [0, 9.2, 10, 12.5, 99.4, 99.6, 100]],
    ['a share', { kind: 'percentunit' }, [0.05, 0.994, 0.996, 1]],
    ['a suffix', { kind: 'suffix', suffix: 'req' }, [0, 12, 12.5, 999, 1000, 1234, 0.0123]],
    ['bytes', { kind: 'bytes' }, [1, 1000, 1100, 1023 * 1024, 2 ** 31]],
    ['bits a second', { kind: 'bits', prefix: 'si', perSecond: true }, [1, 1000, 1100, 2 ** 31]],
    ['time', { kind: 'time', base: 's' }, [0, 0.0012, 1, 59, 61, 3600, 1e6]],
    ['a number', { kind: 'none' }, [0, 5, 99, 100, 1000, 12345, 0.0123, -7]],
    ['a plain number', { kind: 'plain' }, [0, 5, 99, 100, 12345, 1234567]],
  ] as const)('the values of the moment move nothing: %s', (_name, unit, values) => {
    for (const states of [false, true]) {
      const spec: StatSpec = { ...SPEC, unit, states };
      const first = everywhere(spec, values[0]);
      for (const v of [...values, NaN]) expect(everywhere(spec, v), String(v)).toBe(first);
      // Nor does the first problem, its recovery, or no state at all.
      for (const state of ['failing', 'ok', null] as const)
        expect(everywhere(spec, values[1], { state }), String(state)).toBe(first);
    }
  });

  it('nor do mapped values: the longest text that can show counts', () => {
    const state = (x: 'ok' | 'failing') => ({ role: 'state', state: x }) as const;
    const mappings = [
      { match: { kind: 'value', value: 1 }, text: 'UP', colour: state('ok') },
      { match: { kind: 'value', value: 0 }, text: 'DOWN', colour: state('failing') },
    ] as const;
    const f = { unit: { kind: 'none' }, decimals: null, noValue: 'no data', mappings } as const;
    const fieldFormat = Object.fromEntries(tiles(102).map((x) => [x.key, f]));
    const spec: StatSpec = { ...SPEC, fieldFormat, states: true };
    const first = everywhere(spec, 1, { state: 'ok' });
    for (const [v, s] of [
      [0, 'failing'],
      [7, null],
      [NaN, null],
    ] as const)
      expect(everywhere(spec, v, { state: s }), String(v)).toBe(first);
    // A longer text that no value has now counts too.
    const more = { ...f, mappings: [...mappings, { ...mappings[1], text: 'BROKEN!' }] };
    const longer = {
      ...spec,
      fieldFormat: Object.fromEntries(tiles(102).map((x) => [x.key, more])),
    };
    expect(everywhere(longer, 1, { state: 'ok' })).not.toBe(first);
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
    // A problem has a mark, so that it isn't told by its colour alone.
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
      const x = show(all, w, h, { unit: { kind: 'percent' }, states: true });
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

  it('a value without a state is a neutral cell; without a value it is hollow', () => {
    for (const theme of ['dark', 'light'] as const) {
      const t = themeColours(theme);
      expect(contrast(t.neutral, colour[theme]['surface-1']), theme).toBeGreaterThanOrEqual(3);
    }
    // Nor does one that thresholds can't judge show another colour (T22-032).
    const unjudged = tiles(102, () => ({ state: null, unjudged: true, colourIndex: 2 }));
    for (const colourMode of ['background', 'value', 'none'] as const)
      expect(new Set(cells(show(unjudged, 195, 57, { colourMode }))), colourMode).toEqual(
        new Set([c.neutral]),
      );
    const all = tiles(102, (i) => ({ state: null, value: i === 3 ? NaN : 1 }));
    const none = show(all, 195, 57, { colourMode: 'none' });
    expect(cells(none)[4]).toBe(c.neutral);
    expect(cells(none)[3]).toBe(c.chip);
    // Its edge alone.
    const edges = none.layer().calls('stroke');
    expect(edges.map((o) => o.strokeStyle)).toEqual([c.neutral]);
    for (const colourMode of ['background', 'value'] as const) {
      const x = show(all, 195, 57, { colourMode });
      expect(cells(x)[3], colourMode).toBe(c.chip);
      expect(cells(x)[4], colourMode).not.toBe(c.chip);
      expect(x.layer().calls('stroke')).toHaveLength(1);
    }
  });

  it('failing, degraded, watch and unknown have marks of their own shape from 6 px on', () => {
    const states = ['failing', 'degraded', 'watch', 'unknown'] as const;
    for (const [w, h, least] of [
      [195, 48, 6],
      [195, 57, 7],
      [195, 66, 8],
      [210, 85, 10],
    ] as const) {
      const shape = (state: StatTile['state']): string => {
        const all = tiles(102, () => ({ state, ...(state === 'unknown' ? { mapped: true } : {}) }));
        const x = show(all, w, h);
        const { rects, step } = statLayout({ ...SPEC, states: true }, all, w, h);
        const r = rects[0];
        if (r === undefined) throw new Error('no cell');
        expect(step).toBe('wall');
        expect(Math.min(r.width, r.height)).toBe(least);
        const marks = x
          .layer()
          .calls('fillRect')
          .map((o) => o.args.map(Number))
          .filter(([px = 0, py = 0]) => px >= r.x && px < r.x + r.width && py < r.y + r.height)
          .filter(([, , mw = 0, mh = 0]) => mw <= r.width && mh <= r.height);
        for (const [px = 0, py = 0, mw = 0, mh = 0] of marks) {
          // Whole px inside the cell, with a px of its colour around.
          for (const v of [px, py, mw, mh]) expect(Number.isInteger(v)).toBe(true);
          expect(px).toBeGreaterThan(r.x);
          expect(px + mw).toBeLessThan(r.x + r.width);
        }
        return JSON.stringify(marks);
      };
      expect(shape('ok')).toBe('[]');
      expect(new Set(states.map(shape)).size, String(least)).toBe(4);
    }
  });

  it('a problem in one row, as asked, has its value too', () => {
    const all = tiles(4, (i) => ({ value: 12.4 + i, ...(i === 3 ? { state: 'failing' } : {}) }));
    const ms = { unit: { kind: 'time', base: 'ms' }, orientation: 'horizontal' } as const;
    const x = show(all, 252, 130, { ...ms, states: true });
    const texts = x
      .layer()
      .calls('fillText')
      .map((o) => String(o.args[0]));
    expect(texts.filter((t) => /^1\d(\.\d)? ms$/.test(t))).toHaveLength(4);
  });
});

describe('unit:stat-text (layout and canvas together)', () => {
  const NAMES = {
    hosts: (i: number) => `probe-host-${String(i)}`,
    short: (i: number) => `n${String(i)}`,
    long: (i: number) => `checkout-service-${String(i)}.example.org`,
  };
  const UNITS = [
    { kind: 'percent' },
    { kind: 'none' },
    { kind: 'bytes' },
    { kind: 'time', base: 'ms' },
  ] as const;
  const draw = (all: readonly StatTile[], w: number, h: number, spec: StatSpec): Harness => {
    const x: Harness = harness(Canvas2DEngine);
    x.frame.setSpec(spec);
    x.frame.setData({ kind: 'stats', tiles: all, coverage: EMPTY_COVERAGE });
    x.frame.setTimeWindow({ fromMs: 0, toMs: 60_000 });
    x.frame.resize(w, h, 1);
    x.flush();
    return x;
  };
  /** The tiles of `l` that have a text in them. */
  const written = (x: Harness, l: ReturnType<typeof statLayout>): number => {
    const all = x.layer().calls('fillText');
    return l.rects.filter((r) =>
      all.some(({ args }) => {
        const [tx, ty] = [Number(args[1]), Number(args[2])];
        return tx >= r.x && tx < r.x + r.width && ty >= r.y && ty < r.y + r.height;
      }),
    ).length;
  };
  const SIZES = [90, 160, 195, 252, 300, 400, 500, 700, 1000].flatMap((w) =>
    [30, 57, 60, 90, 130, 220].map((h) => [w, h] as const),
  );

  it('the sizes whose names were lost have them', () => {
    for (const [n, w, h] of [
      [12, 400, 90],
      [3, 195, 57],
      [6, 400, 60],
      [8, 500, 57],
    ] as const) {
      const all = tiles(n, (i) => ({ name: NAMES.hosts(i), state: null }));
      const spec: StatSpec = { ...SPEC, textMode: 'name' };
      const x = draw(all, w, h, spec);
      expect(statLayout(spec, all, w, h).step, `${String(n)} at ${String(w)}`).toBe('tiles');
      expect(x.layer().calls('fillText'), `${String(n)} at ${String(w)}`).toHaveLength(n);
    }
  });

  it.each(['hosts', 'short', 'long'] as const)(
    'name mode, %s: every tile has its name, wherever the plain grid had room for one',
    (kind) => {
      for (const states of [false, true])
        for (const n of [2, 3, 6, 8, 12, 30])
          for (const [w, h] of SIZES) {
            const at = `${String(n)} at ${String(w)} x ${String(h)}`;
            const all = tiles(n, (i) => ({
              name: NAMES[kind](i),
              state: states && i === 1 ? 'failing' : null,
            }));
            const spec: StatSpec = { ...SPEC, textMode: 'name', states };
            const l = statLayout(spec, all, w, h);
            if (l.step === 'tiles') expect(written(draw(all, w, h, spec), l), at).toBe(n);
            // What the grid of ⌈√n⌉ columns had room for (7 px a character here): six letters or the whole name.
            const old = statGrid(n, w, h);
            const room = Math.min(...old.map((r) => r.width)) - 16;
            const least = Math.max(...all.map((x) => 7 * Math.min(x.name.length, 7)));
            const had =
              Math.min(...old.map((r) => r.height)) >= 18 && room >= least + (states ? 14 : 0);
            if (had) expect(l.step, at).toBe('tiles');
          }
    },
  );

  it.each([undefined, 'value', 'valueAndName'] as const)(
    'text mode %s: every tile has a text',
    (textMode) => {
      for (const unit of UNITS)
        for (const colourMode of ['value', 'background', 'none'] as const)
          for (const n of [2, 8, 30])
            for (const [w, h] of SIZES) {
              const spec: StatSpec = {
                ...SPEC,
                unit,
                colourMode,
                states: true,
                ...(textMode === undefined ? {} : { textMode }),
              };
              const all = tiles(n, (i) => ({
                value: [0.5, 9.87, 99.6, 100, 47.25][i % 5] ?? 0,
                state: i === 1 ? 'degraded' : 'ok',
              }));
              const l = statLayout(spec, all, w, h);
              const at = `${unit.kind} ${String(n)} at ${String(w)} x ${String(h)}`;
              if (l.step === 'tiles') expect(written(draw(all, w, h, spec), l), at).toBe(n);
            }
    },
  );

  it('a value alone keeps 8 px from the edges where it has room for them', () => {
    const spec: StatSpec = { ...SPEC, unit: { kind: 'suffix', suffix: 'd' } };
    const all = tiles(8, () => ({ value: 5 }));
    const l = statLayout(spec, all, 480, 57);
    expect(l.named).toBe(false);
    for (const { args } of draw(all, 480, 57, spec).layer().calls('fillText')) {
      const x = Number(args[1]);
      const r = l.rects.find((q) => x >= q.x && x < q.x + q.width);
      expect(x - (r?.x ?? Infinity)).toBeGreaterThanOrEqual(8);
      expect((r?.x ?? 0) + (r?.width ?? 0) - x - 7 * String(args[0]).length).toBeGreaterThanOrEqual(
        8,
      );
    }
  });

  it('a value longer than its unit’s usual is shorter, not lost, and takes no text from the others', () => {
    const all = tiles(8, (i) => ({ value: i === 2 ? -123.4 : i === 5 ? 0.00123 : 12.4 + i }));
    const spec: StatSpec = { ...SPEC, unit: { kind: 'suffix', suffix: 'ms' } };
    const x = draw(all, 500, 57, spec);
    expect(written(x, statLayout(spec, all, 500, 57))).toBe(8);
    const texts = x
      .layer()
      .calls('fillText')
      .map((o) => o.args[0]);
    expect(texts).toContain('12.4 ms');
  });

  it('a problem has its value where two rows have room for it, not its glyph alone in one', () => {
    for (const [n, w, bad, unit] of [
      [4, 195, 100, { kind: 'percent' }],
      [6, 303, 100, { kind: 'percent' }],
      [4, 192, -12.3, { kind: 'percent' }],
      [4, 248, 7447 * 86_400, { kind: 'time', base: 's' }],
    ] as const) {
      const all = tiles(n, (i) => (i === 0 ? { value: bad, state: 'failing' } : { value: 40 + i }));
      const spec: StatSpec = { ...SPEC, unit, states: true };
      const texts = draw(all, w, 57, spec)
        .layer()
        .calls('fillText')
        .map((o) => String(o.args[0]));
      expect(texts, `${String(bad)} at ${String(w)}`).toContain('■');
      expect(
        texts.filter((t) => /\d/.test(t)),
        `${String(bad)} at ${String(w)}`,
      ).toHaveLength(n);
    }
  });
});

/** What a drawn number says: the least and the greatest value that it can stand for, in the unit's base. */
function readBack(text: string, unit: Unit): readonly [number, number] {
  const m = /^([<>]?)(-?\d+(?:\.\d+)?(?:e[+-]\d+)?) ?(.*)$/.exec(text);
  if (m === null) throw new Error(`not a number: ${text}`);
  const [, bound = '', digits = '', rest = ''] = m;
  const tail =
    unit.kind === 'suffix'
      ? rest.replace(new RegExp(` ?${unit.suffix}$`), '')
      : unit.kind === 'percent' || unit.kind === 'percentunit'
        ? rest.replace(/ ?%$/, '')
        : rest.replace(/\/s$/, '');
  const TIME = { ns: 1e-9, µs: 1e-6, ms: 1e-3, s: 1, min: 60, h: 3600, d: 86_400 } as const;
  const si = (x: string): number => 1000 ** ['', 'k', 'M', 'G', 'T', 'P'].indexOf(x);
  const scale =
    unit.kind === 'time'
      ? TIME[tail as keyof typeof TIME] / TIME[unit.base === 'us' ? 'µs' : unit.base]
      : unit.kind === 'bytes'
        ? 1024 ** ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'].indexOf(tail)
        : unit.kind === 'bits'
          ? si(tail.replace(/b$/, ''))
          : si(tail) * (unit.kind === 'percentunit' ? 0.01 : 1);
  if (!(scale > 0)) throw new Error(`no scale: ${text}`);
  const v = Number(digits) * scale;
  if (bound === '<') return [Number.MIN_VALUE, v];
  if (bound === '>') return [v, -Number.MIN_VALUE];
  const [mantissa = '', exponent = '0'] = digits.split('e');
  const half = (0.5 * scale * 10 ** Number(exponent)) / 10 ** (mantissa.split('.')[1]?.length ?? 0);
  // An integer of three digits is a rounded one; the rest is the arithmetic's.
  const slack = half * (1 + 1e-6) + Math.abs(v) * 1e-9;
  return [v - slack, v + slack];
}

describe('unit:stat-short-values', () => {
  const UNITS: readonly Unit[] = [
    { kind: 'none' },
    { kind: 'plain' },
    { kind: 'suffix', suffix: 'cores' },
    { kind: 'suffix', suffix: 'req/s' },
    { kind: 'percent' },
    { kind: 'percentunit' },
    { kind: 'bytes' },
    { kind: 'bits', prefix: 'si', perSecond: true },
    { kind: 'time', base: 's' },
    { kind: 'time', base: 'ns' },
  ];
  const VALUES = Array.from({ length: 22 }, (_, k) => 10 ** (k - 6)).flatMap((e) =>
    [1, 1.23, 4.2, 4.96, 9.96].flatMap((m) => [m * e, -m * e]),
  );
  /** `text` stands for `v`: within its own rounding, and never as zero. */
  const says = (text: string, v: number, unit: Unit): void => {
    const [lo, hi] = readBack(text, unit);
    const at = `${String(v)} ${JSON.stringify(unit)} as ${text}`;
    expect(v, at).toBeGreaterThanOrEqual(lo);
    expect(v, at).toBeLessThanOrEqual(hi);
    expect(Number(/-?\d+(\.\d+)?/.exec(text)?.[0]), at).not.toBe(0);
  };

  it('every shorter form, read back, is the value within its own rounding, and never zero', () => {
    for (const unit of UNITS)
      for (const v of VALUES.filter((x) => Math.abs(x) <= 1e15))
        for (const text of [
          smallValueText({ ...SPEC, unit }, '', v),
          ...shorterValueTexts({ ...SPEC, unit }, '', v),
        ])
          says(text, v, unit);
  });

  it('and so is every number that a grid draws, at every size', () => {
    for (const unit of UNITS)
      for (const states of [false, true])
        for (const [n, w, h] of [
          [4, 192, 57],
          [4, 192, 108],
          [4, 346, 57],
          [8, 512, 57],
          [6, 303, 57],
          [2, 130, 60],
        ] as const)
          for (let k = 0; k < VALUES.length; k += n) {
            const some = VALUES.slice(k, k + n).filter((x) => Math.abs(x) <= 1e15);
            if (some.length < 2) continue;
            const all = tiles(some.length, (i) => ({
              name: 'abcdefgh'.charAt(i).repeat(5),
              value: some[i] ?? 0,
              state: states && i === 1 ? 'failing' : null,
            }));
            const spec: StatSpec = { ...SPEC, unit, states };
            const l = statLayout(spec, all, w, h);
            const x: Harness = harness(Canvas2DEngine);
            x.frame.setSpec(spec);
            x.frame.setData({ kind: 'stats', tiles: all, coverage: EMPTY_COVERAGE });
            x.frame.setTimeWindow({ fromMs: 0, toMs: 60_000 });
            x.frame.resize(w, h, 1);
            x.flush();
            for (const { args } of x.layer().calls('fillText')) {
              const text = String(args[0]);
              if (!/\d/.test(text)) continue;
              const [tx, ty] = [Number(args[1]), Number(args[2])];
              const at = l.rects.findIndex(
                (r) => tx >= r.x && tx < r.x + r.width && ty >= r.y && ty < r.y + r.height,
              );
              says(text, some[at] ?? NaN, unit);
            }
          }
  });

  it('small values say that they are some', () => {
    const at = (v: number, unit: Unit) => shorterValueTexts({ ...SPEC, unit }, '', v);
    const cores: Unit = { kind: 'suffix', suffix: 'cores' };
    expect(at(0.00123, { kind: 'none' })).toEqual(['<0.01', '<1']);
    expect(at(-0.00123, { kind: 'none' })).toEqual(['>-0.01', '>-1']);
    expect(at(0.0042, cores)).toEqual(['<0.01 cores', '<1 cores']);
    expect(at(0.126, cores)).toEqual(['0.13 cores', '<1 cores']);
    expect(smallValueText({ ...SPEC, unit: { kind: 'percent' } }, '', -0.2)).toBe('>-1 %');
    // The unit's own letters are no exponent.
    expect(at(12.34, cores)).toEqual(['12 cores']);
    expect(at(1235, { kind: 'percent' })).toEqual(['1235%', '1.24k%', '1.2k%']);
  });

  it('zero as the panel’s own decimals write it stays', () => {
    const all = tiles(4, () => ({ value: 0.0012 }));
    const f = { unit: { kind: 'none' }, decimals: 2, noValue: null } as const;
    const fieldFormat = Object.fromEntries(all.map((x) => [x.key, f]));
    const x: Harness = harness(Canvas2DEngine);
    x.frame.setSpec({ ...SPEC, fieldFormat });
    x.frame.setData({ kind: 'stats', tiles: all, coverage: EMPTY_COVERAGE });
    x.frame.setTimeWindow({ fromMs: 0, toMs: 60_000 });
    x.frame.resize(400, 120, 1);
    x.flush();
    expect(
      x
        .layer()
        .calls('fillText')
        .map((o) => o.args[0]),
    ).toContain('0.00');
  });

  it('a percentage of four digits has a text in every tile', () => {
    const all = tiles(4, () => ({ value: 1235 }));
    const x: Harness = harness(Canvas2DEngine);
    x.frame.setSpec({ ...SPEC, unit: { kind: 'percent' } });
    x.frame.setData({ kind: 'stats', tiles: all, coverage: EMPTY_COVERAGE });
    x.frame.setTimeWindow({ fromMs: 0, toMs: 60_000 });
    x.frame.resize(172, 57, 1);
    x.flush();
    expect(
      x
        .layer()
        .calls('fillText')
        .filter((o) => /^1.*%$/.test(String(o.args[0]))),
    ).toHaveLength(4);
  });
});
