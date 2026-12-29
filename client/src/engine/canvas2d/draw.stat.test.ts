/**
 * The stat tile's layout (#282 Part 2a §4.4, ADR-0022 §4): the value centred, a reserved subline,
 * and a full-bleed sparkline under the head with a shaded area that spans the first to the last
 * finite point in the window and follows the line across absent points.
 */
import { describe, expect, it } from 'vitest';
import type { FrameData, StatSpec, StatTile, VisSpec } from '../api';
import { EMPTY_COVERAGE, type SeriesFrame } from '../../data/frames';
import { colour } from '../../styles/tokens';
import { harness, seriesData, seriesFrame, type Harness } from '../../test/engineHarness';
import type { RecordedOp } from '../../test/recordingContext';
import { Canvas2DEngine } from './Canvas2DEngine';
import { themeColours, withAlpha } from './palette';
import { groundOf, lightOf } from './statGround';
import { statGrid, statLayout } from './statLayout';

const KEY = '0000000000000003';
const SPEC: VisSpec = { kind: 'stat', title: 'T', unit: { kind: 'none' }, colourMode: 'value' };
const SEC = 1_000;
const MIN = 60 * SEC;

function show(
  data: FrameData,
  w: { fromMs: number; toMs: number },
  cssW: number,
  cssH: number,
  spec: VisSpec = SPEC,
): Harness {
  const h = harness(Canvas2DEngine);
  h.frame.setSpec(spec);
  h.frame.setData(data);
  h.frame.setTimeWindow(w);
  h.frame.resize(cssW, cssH, 1);
  h.flush();
  return h;
}

type Pt = readonly [number, number];

/** The vertices of the path that ends at `ops[end]` (back to its `beginPath`). */
function pathBefore(ops: readonly RecordedOp[], end: number): Pt[] {
  let start = end;
  while (start > 0 && ops[start]?.op !== 'beginPath') start -= 1;
  return ops
    .slice(start, end)
    .filter((o) => o.op === 'moveTo' || o.op === 'lineTo')
    .map((o) => [Number(o.args[0]), Number(o.args[1])] as const);
}

function areaOf(h: Harness): { fill: number; pts: Pt[] } {
  const ops = h.layer().ops;
  const fill = ops.findIndex((o) => o.op === 'fill' && o.fillStyle === 'gradient-or-pattern');
  expect(fill, 'an area fill with a gradient').toBeGreaterThanOrEqual(0);
  return { fill, pts: pathBefore(ops, fill) };
}

function lineOf(h: Harness): { stroke: number; pts: Pt[] } {
  const ops = h.layer().ops;
  const stroke = ops.findIndex((o) => o.op === 'stroke');
  expect(stroke, 'a sparkline stroke').toBeGreaterThanOrEqual(0);
  return { stroke, pts: pathBefore(ops, stroke) };
}

describe('unit:stat-layout', () => {
  const ts = Array.from({ length: 30 }, (_, i) => i * MIN);
  const vs = ts.map((_, i) => (i % 5) + 1);
  const s = seriesFrame(KEY, ts, vs);
  const w = { fromMs: 0, toMs: 29 * MIN };
  // A total has no labels: its colour comes from its panel's title, `T`.

  it('draws the value centred and a shaded full-bleed sparkline under the head', () => {
    const h = show(seriesData(s), w, 300, 160);
    const value = h.layer().calls('fillText')[0];
    expect(value?.args.slice(1)).toEqual([146.5, 44]);
    expect(value?.textAlign).toBe('left');
    // The area under the line: from the head (104 px on a 160 px tile) to the foot, in three stops.
    expect(
      h
        .layer()
        .calls('createLinearGradient')
        .map((o) => o.args),
    ).toContainEqual([0, 104, 0, 160]);
    const light = lightOf(themeColours('dark'), { ...SPEC, kind: 'stat' }, tile(s), true);
    const stops = h
      .layer()
      .calls('addColorStop')
      .map((o) => o.args);
    expect(stops).toContainEqual([0, withAlpha(light, 0.75)]);
    expect(stops).toContainEqual([1, withAlpha(light, 0)]);
    const area = areaOf(h);
    expect(area.pts.slice(-2)).toEqual([
      [300, 160],
      [0, 160],
    ]);
    const line = lineOf(h);
    expect(line.stroke).toBeGreaterThan(area.fill);
    expect(line.pts[0]?.[0]).toBe(0);
    expect(line.pts.at(-1)?.[0]).toBe(300);
  });

  it('draws no sparkline below 104 px, and one point as a dot without an area', () => {
    const short = show(seriesData(s), w, 300, 103);
    expect(short.layer().calls('stroke')).toHaveLength(0);
    const one = seriesFrame(KEY, [0, 15 * MIN, 29 * MIN], [NaN, 3, NaN]);
    const dot = show(seriesData(one), w, 300, 160);
    expect(dot.layer().calls('arc')).toHaveLength(1);
    // No line, so no stroke and no area.
    expect(dot.layer().calls('stroke')).toHaveLength(0);
    expect(dot.layer().calls('lineTo')).toHaveLength(0);
  });

  it('withAlpha appends the alpha byte', () => {
    expect(withAlpha('#7AA2D6', 0.28)).toBe('#7AA2D647');
    expect(withAlpha('#7aa2d6', 0)).toBe('#7AA2D600');
    expect(withAlpha('#7AA2D6', 2)).toBe('#7AA2D6FF');
  });
});

describe('unit:stat-area-span', () => {
  const w = { fromMs: 0, toMs: 100 * SEC };

  it('(a) closes straight down at the first and last finite points', () => {
    const ts = [20, 30, 40, 50, 60, 70, 80].map((x) => x * SEC);
    const s = seriesFrame(KEY, ts, [1, 4, 2, 5, 3, 6, 2]);
    const area = areaOf(show(seriesData(s), w, 300, 160));
    expect(area.pts.slice(-2)).toEqual([
      [240, 160],
      [60, 160],
    ]);
    for (const [x] of area.pts) {
      expect(x).toBeGreaterThanOrEqual(60);
      expect(x).toBeLessThanOrEqual(240);
    }
  });

  it('(b) follows the line across a gap, never dropping to the bottom inside it', () => {
    const ts = [0, 10, 20, 30, 40, 60, 70, 80, 90, 100].map((x) => x * SEC);
    const s = seriesFrame(KEY, ts, [1, 4, 2, 5, 3, 6, 2, 4, 1, 3]);
    const h = show(seriesData(s), w, 300, 160);
    const area = areaOf(h);
    const line = lineOf(h);
    expect(area.pts.slice(0, -2)).toEqual(line.pts);
    for (const [x, y] of area.pts) {
      if (x > 120 && x < 180) expect(y).not.toBe(160);
    }
  });
});

/** A tile of `s` (no state, name or baseline unless given). */
function tile(s: SeriesFrame | null, o: Partial<StatTile> = {}): StatTile {
  return {
    key: s?.key ?? KEY,
    labels: s?.labels ?? {},
    name: '',
    value: s === null ? 0 : (s.values[s.values.length - 1] ?? NaN),
    state: null,
    baseline: null,
    anomaly: null,
    spark: s === null ? null : { timestamps: s.timestamps, values: s.values },
    ...o,
  };
}

const stats = (tiles: readonly StatTile[]): FrameData => ({
  kind: 'stats',
  tiles,
  coverage: { ...EMPTY_COVERAGE, total: tiles.length, drawn: tiles.length },
});

const texts = (h: Harness): string[] =>
  h
    .layer()
    .calls('fillText')
    .map((o) => String(o.args[0]));

describe('unit:stat-defaults (frame)', () => {
  const ts = Array.from({ length: 30 }, (_, i) => i * MIN);
  const s = seriesFrame(
    KEY,
    ts,
    ts.map((_, i) => (i % 5) + 1),
  );
  const w = { fromMs: 0, toMs: 29 * MIN };

  it('the trend of a single tile stays above the name at its foot', () => {
    const one = [tile(s, { name: 'lines' })];
    for (const h of [108, 120, 200]) {
      const low = (mode: 'value' | 'valueAndName'): number =>
        Math.max(
          ...lineOf(show(stats(one), w, 348, h, { ...SPEC, textMode: mode })).pts.map((p) => p[1]),
        );
      // The name's line is 15 px high, 4 px from the bottom.
      expect(low('valueAndName'), String(h)).toBeLessThanOrEqual(h - 4 - 15);
      expect(low('value'), String(h)).toBeGreaterThanOrEqual(low('valueAndName'));
    }
  });

  it('one stateless tile draws exactly what its series draws (today’s stat-sparkline)', () => {
    const a = show(seriesData(s), w, 300, 160).layer().ops;
    const b = show(stats([tile(s)]), w, 300, 160).layer().ops;
    expect(b).toEqual(a);
  });

  it('reports its sparkline axis, manual when the spec fixes it', () => {
    const auto = show(stats([tile(s)]), w, 300, 160);
    expect(auto.a11y.at(-1)?.valueAxis).toEqual({ min: 1, max: 5, manual: false });
    const fixed = show(stats([tile(s)]), w, 300, 160, {
      ...SPEC,
      valueRange: { min: 0, max: 200 },
    });
    expect(fixed.a11y.at(-1)?.valueAxis).toEqual({ min: 0, max: 200, manual: true });
  });
});

describe('unit:stat-grid-draw', () => {
  const k = (n: number): string => n.toString(16).padStart(16, '0');
  const three = [
    tile(null, { key: k(1), name: 's1', value: 9, state: 'failing' }),
    tile(null, { key: k(2), name: 's2', value: 5, state: 'watch' }),
    tile(null, { key: k(3), name: 's3', value: 1, state: 'ok' }),
  ];
  const w = { fromMs: 0, toMs: 60 * MIN };

  it('every tile of a grid shows its name and value, even with value-only text', () => {
    for (const textMode of [undefined, 'value', 'valueAndName'] as const) {
      const h = show(stats(three), w, 300, 200, { ...SPEC, ...(textMode ? { textMode } : {}) });
      const all = texts(h);
      for (const t of ['s1', 's2', 's3', '9', '5', '1']) expect(all).toContain(t);
    }
  });

  describe('tiles too small for name and value', () => {
    const hosts = Array.from({ length: 24 }, (_, n) =>
      tile(null, {
        key: k(n + 1),
        name: `dev-pulsusdb-${String(n).padStart(2, '0')}`,
        value: 10 + n,
        state: n === 6 ? 'watch' : 'ok',
      }),
    );
    /** The texts with their boxes inside their tile: 7 px a character, 12 px high. */
    const inside = (
      h: Harness,
      rects: readonly { x: number; y: number; width: number; height: number }[],
    ) => {
      for (const o of h.layer().calls('fillText')) {
        const [t, x, y] = [String(o.args[0]), Number(o.args[1]), Number(o.args[2])];
        const r = rects.find(
          (q) => x >= q.x && x < q.x + q.width && y >= q.y && y < q.y + q.height,
        );
        expect(r, t).toBeDefined();
        if (r === undefined) continue;
        expect(x - r.x, t).toBeGreaterThanOrEqual(3);
        expect(r.x + r.width - x - 7 * t.length, t).toBeGreaterThanOrEqual(3);
        expect(y - 6 - r.y, t).toBeGreaterThanOrEqual(3);
        expect(r.y + r.height - y - 6, t).toBeGreaterThanOrEqual(3);
      }
    };
    const at = (w_: number, h_: number, o: Partial<StatSpec> = {}) => {
      const h = show(stats(hosts), w, w_, h_, { ...SPEC, graphMode: 'none', ...o });
      const spec: StatSpec = { ...SPEC, kind: 'stat', graphMode: 'none', ...o };
      const { step, rects } = statLayout(spec, hosts, w_, h_);
      if (step === 'tiles') inside(h, rects);
      return texts(h);
    };

    it('the value alone, whole and off the edges; that of a problem in its shortest form', () => {
      const all = at(230, 110, { unit: { kind: 'percent' } });
      expect(all).toHaveLength(25);
      expect(all).toEqual(expect.arrayContaining(['10 %', '33 %', '◐', '16%']));
      expect(all.some((x) => x.includes('…') || x.startsWith('dev'))).toBe(false);
    });

    it('percentages round where their decimals have no room, also where the panel asks for some', () => {
      const some = hosts.map((x, n) => ({ ...x, value: n === 0 ? 0.2 : n + 0.7 }));
      const unit = { kind: 'percent' } as const;
      const draw = (o: Partial<StatSpec>) => {
        const h = show(stats(some), w, 230, 110, { ...SPEC, graphMode: 'none', unit, ...o });
        inside(h, statGrid(some.length, 230, 110));
        return texts(h);
      };
      expect(draw({})).toEqual(expect.arrayContaining(['<1 %', '2 %', '24 %']));
      const fieldFormat = Object.fromEntries(
        some.map((x) => [x.key, { unit, decimals: 1, noValue: null }]),
      );
      expect(draw({ fieldFormat })).toEqual(expect.arrayContaining(['<1 %', '2 %', '24 %']));
    });

    it('a wall where not even the values fit: no text but for the glyph', () => {
      expect(at(106, 110)).toEqual(['◐']);
      expect(at(230, 80)).toEqual(['◐']);
      expect(at(230, 110, { textMode: 'name' })).toEqual(['◐']);
    });

    it('the value stands on the line of its name', () => {
      const h = show(stats(hosts.slice(0, 3)), w, 500, 130, {
        ...SPEC,
        graphMode: 'none',
        orientation: 'vertical',
      });
      const at = (text: string) =>
        h
          .layer()
          .calls('fillText')
          .find((o) => o.args[0] === text)?.args[2];
      expect(at('10')).toBeDefined();
      expect(Math.abs(Number(at('10')) - Number(at('dev-pulsusdb-00')))).toBeLessThanOrEqual(1);
    });

    it('low but wide tiles have both on one line', () => {
      const all = at(700, 24 * 24, { orientation: 'vertical' });
      expect(all).toEqual(expect.arrayContaining(['dev-pulsusdb-00', '10', '◐']));
    });
  });

  it('name mode shows the names alone', () => {
    const all = texts(show(stats(three), w, 300, 200, { ...SPEC, textMode: 'name' }));
    expect(all).toEqual(expect.arrayContaining(['s1', 's2', 's3']));
    expect(all).not.toContain('9');
  });

  it('name mode draws short names whole in wide tiles, and truncates only what cannot fit', () => {
    const phases = [
      tile(null, { key: k(1), name: 'Failed', value: 3, state: 'failing' }),
      tile(null, { key: k(2), name: 'Pending', value: 1, state: 'watch' }),
      tile(null, { key: k(3), name: 'Unknown', value: 0, state: 'ok' }),
    ];
    const wide = texts(show(stats(phases), w, 900, 200, { ...SPEC, textMode: 'name' }));
    expect(wide).toEqual(expect.arrayContaining(['Failed', 'Pending', 'Unknown']));
    expect(wide.filter((x) => x.endsWith('…'))).toEqual([]);
    // 7 px a character: a 40-character name cannot fit a 2-column tile of a 300 px frame.
    const long = 'x'.repeat(40);
    const narrow = texts(
      show(stats([...phases.slice(0, 2), tile(null, { key: k(4), name: long })]), w, 300, 200, {
        ...SPEC,
        textMode: 'name',
      }),
    );
    expect(narrow).not.toContain(long);
    expect(narrow.some((x) => x.startsWith('xx') && x.endsWith('…'))).toBe(true);
    expect(narrow).toEqual(expect.arrayContaining(['Failed', 'Pending']));
  });

  it('a single name-mode tile draws a short name whole', () => {
    const one = [tile(null, { key: k(1), name: 'Running', value: 4 })];
    const all = texts(show(stats(one), w, 400, 160, { ...SPEC, textMode: 'name' }));
    expect(all).toContain('Running');
    expect(all.filter((x) => x.endsWith('…'))).toEqual([]);
  });

  /** The WCAG contrast of two `#RRGGBB` colours. */
  const contrast = (x: string, y: string): number => {
    const lum = (c: string): number => {
      const [r, g, b] = [1, 3, 5].map((k) => {
        const v = parseInt(c.slice(k, k + 2), 16) / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
    };
    const [a, b] = [lum(x), lum(y)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
  const inkOf = (h: Harness, text: string): string | undefined =>
    h
      .layer()
      .calls('fillText')
      .find((o) => o.args[0] === text)?.fillStyle;
  const fills = (h: Harness): string[] =>
    h
      .layer()
      .calls('addColorStop')
      .map((o) => String(o.args[1]));

  it("value mode: figures and glyph shine in the state's hue, and no tile is filled", () => {
    const h = show(stats(three), w, 300, 200);
    const c = themeColours('dark');
    for (const x of three) {
      const light = lightOf(c, { ...SPEC, kind: 'stat' }, x, false);
      expect(inkOf(h, String(x.value))).toBe(light);
      expect(groundOf(c, { title: 'T', colourMode: 'value' }, x, false)).toBeNull();
    }
    expect(texts(h)).toEqual(expect.arrayContaining(['■', '◐']));
    expect(inkOf(h, '■')).toBe(inkOf(h, '9'));
  });

  it("background mode fills every tile: with its state's colour, a plain one with its own", () => {
    // Filled is the default.
    const spec: VisSpec = { kind: 'stat', title: 'T', unit: { kind: 'none' } };
    const all = [...three, tile(null, { key: k(8), labels: { job: 'x' }, name: 's8', value: 4 })];
    const h = show(stats(all), w, 300, 200, spec);
    const c = themeColours('dark');
    for (const x of all) {
      const g = groundOf(c, spec, x, false);
      expect(fills(h)).toContain(g?.colour);
      expect(inkOf(h, String(x.value))).toBe(g?.text);
    }
    expect(groundOf(c, spec, tile(null, { value: NaN }), true)).toBeNull();
  });

  it('none: the figures are in the text colour, whatever the state', () => {
    const h = show(stats(three), w, 300, 200, { ...SPEC, colourMode: 'none' });
    for (const x of three) expect(inkOf(h, String(x.value))).toBe(colour.dark.text);
  });

  it('every text keeps 4.5:1, on a ground and on a plain card, in both themes (VL-009)', () => {
    for (const theme of ['dark', 'light'] as const) {
      const c = themeColours(theme);
      for (const st of ['ok', 'watch', 'degraded', 'failing', 'unknown'] as const) {
        const x = tile(null, { state: st, value: 1 });
        const g = groundOf(c, { colourMode: 'background', title: 'T' }, x, true);
        if (g !== null)
          for (const at of [g.colour, g.foot])
            expect(contrast(g.text, at), `${theme} ${st} on ${at}`).toBeGreaterThan(4.5);
        for (const base of ['surface-1', 'surface-2'] as const)
          expect(
            contrast(
              lightOf(c, { kind: 'stat', title: 'T', unit: { kind: 'none' } }, x, true),
              colour[theme][base],
            ),
            `${theme} ${st} on ${base}`,
          ).toBeGreaterThan(theme === 'light' && base === 'surface-2' ? 4 : 4.5);
      }
      for (const title of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
        const plain = tile(null, { value: 1 });
        const spec = { kind: 'stat', title, unit: { kind: 'none' } } as const;
        const g = groundOf(c, { ...spec, colourMode: 'background' }, plain, true);
        for (const at of [g?.colour, g?.foot])
          expect(contrast(g?.text ?? '', at ?? ''), `${theme} ${title}`).toBeGreaterThan(4.5);
        expect(
          contrast(lightOf(c, spec, plain, true), colour[theme]['surface-1']),
          `${theme} ${title}`,
        ).toBeGreaterThan(4.5);
      }
    }
  });

  it('the summary counts every tile; tiles sit in ⌈√n⌉ columns', () => {
    const h = show(stats(three), w, 300, 200);
    expect(h.a11y.at(-1)).toMatchObject({ kind: 'stat', seriesTotal: 3, seriesShown: 3 });
    const names = h
      .layer()
      .calls('fillText')
      .filter((o) => ['s1', 's2', 's3'].includes(String(o.args[0])));
    const xs = names.map((o) => Number(o.args[1]));
    const ys = names.map((o) => Number(o.args[2]));
    // 2 columns: s1 and s3 share x, s1 and s2 share y.
    expect(xs[0]).toBe(xs[2]);
    expect(ys[0]).toBe(ys[1]);
    expect(ys[2]).toBeGreaterThan(ys[0] ?? 0);
  });
});

// #421 (T28-003, ADR-0071): the Canvas 2D tile text in its field's format and no-value text.
describe('stat tile field formats', () => {
  it('decimals and noValue per tile key', () => {
    const k1 = '00000000000000a1';
    const k2 = '00000000000000a2';
    const tileOf = (key: string, value: number): StatTile => ({
      key,
      labels: { job: key },
      name: key,
      value,
      state: null,
      baseline: null,
      anomaly: null,
      spark: null,
    });
    const spec: VisSpec = {
      kind: 'stat',
      title: 'T',
      unit: { kind: 'none' },
      fieldFormat: {
        [k1]: { unit: { kind: 'none' }, decimals: 2, noValue: null },
        [k2]: { unit: { kind: 'none' }, decimals: null, noValue: 'n/a' },
      },
    };
    const data: FrameData = {
      kind: 'stats',
      tiles: [tileOf(k1, 1234), tileOf(k2, NaN)],
      coverage: EMPTY_COVERAGE,
    };
    const h = show(data, { fromMs: 0, toMs: MIN }, 600, 200, spec);
    const texts = h
      .layer()
      .calls('fillText')
      .map((c) => c.args[0] as string);
    // Tabular figures draw each digit apart: the texts in order spell the values.
    expect(texts.join('')).toContain('1.23k');
    expect(texts.join('')).toContain('n/a');
  });
});

describe('unit:value-first (stat, #828)', () => {
  const ts = Array.from({ length: 30 }, (_, i) => i * MIN);
  const s = seriesFrame(
    KEY,
    ts,
    ts.map((_, i) => 100 + i),
  );
  const w = { fromMs: 0, toMs: 29 * MIN };
  const out: VisSpec = { ...SPEC, baselineOffset: '1d', comparison: 'out' };
  const there: VisSpec = { ...SPEC, baselineOffset: '1d' };
  /** Every text but the delta: what it says, where and how. */
  const rest = (h: Harness) =>
    h
      .layer()
      .calls('fillText')
      .filter((o) => !/[▲▼=]/.test(String(o.args[0])))
      .map((o) => [...o.args, o.font]);
  const deltas = (h: Harness) => texts(h).filter((x) => /[▲▼=]/.test(x));

  it.each([
    ['one tile', 300, 160, 1, {}],
    ['one short tile, its delta beside the value', 300, 60, 1, {}],
    ['one tile with its name', 300, 160, 1, { textMode: 'valueAndName' }],
    ['one short tile with its name', 400, 60, 1, { textMode: 'valueAndName' }],
    ['a grid', 600, 200, 3, {}],
    ['a grid of small tiles', 300, 120, 4, { graphMode: 'none' }],
  ] as const)('%s: the comparison lands and nothing moves', (_name, cssW, cssH, n, o) => {
    const tiles = (baseline: (i: number) => number | null) =>
      Array.from({ length: n }, (_, i) =>
        tile(s, {
          key: `${KEY.slice(1)}${String(i)}`,
          name: `s${String(i)}`,
          baseline: baseline(i),
        }),
      );
    const before = show(stats(tiles(() => null)), w, cssW, cssH, { ...out, ...o });
    // Failed: the tiles keep the room too.
    const failed: VisSpec = { ...there, ...o, comparison: 'failed' };
    expect(rest(show(stats(tiles(() => null)), w, cssW, cssH, failed))).toEqual(rest(before));
    // The last of a grid had no value then: it keeps the size of the others.
    const landed = tiles((i) => (n > 1 && i === n - 1 ? null : 104));
    const after = show(stats(landed), w, cssW, cssH, { ...there, ...o });
    expect(deltas(before)).toEqual([]);
    expect(deltas(after)).toHaveLength(Math.max(1, n - 1));
    if (!('textMode' in o)) {
      expect(rest(after)).toEqual(rest(before));
      return;
    }
    // The name follows the delta in one text: it is where it was, but for the delta's own digits.
    expect(rest(after)).toEqual(rest(before).slice(0, 1));
    const nameAt = (h: Harness): number => {
      const c = h
        .layer()
        .calls('fillText')
        .find((x) => String(x.args[0]).includes('s0'));
      return Number(c?.args[1]) + 7 * String(c?.args[0]).indexOf('s0');
    };
    expect(Math.abs(nameAt(after) - nameAt(before))).toBeLessThanOrEqual(14);
  });

  it.each([90, 100, 110])('a grid %i px high shows its values, whatever its deltas', (cssH) => {
    const grid = (baseline: number | null) =>
      stats(
        Array.from({ length: 4 }, (_, i) =>
          tile(s, { key: `${KEY.slice(1)}${String(i)}`, name: `s${String(i)}`, baseline }),
        ),
      );
    const o = { graphMode: 'none' } as const;
    const values = (h: Harness) => texts(h).filter((x) => x === '129');
    expect(values(show(grid(null), w, 600, cssH, { ...out, ...o }))).toHaveLength(4);
    expect(values(show(grid(null), w, 600, cssH, { ...there, ...o }))).toHaveLength(4);
    expect(values(show(grid(104), w, 600, cssH, { ...there, ...o }))).toHaveLength(4);
  });

  it('a short tile whose comparison lands without a delta keeps its value in place', () => {
    const at = (baseline: number | null, spec: VisSpec) =>
      rest(show(stats([tile(s, { baseline })]), w, 300, 60, spec));
    expect(at(0, there)).toEqual(at(null, out));
    expect(at(null, there)).toEqual(at(null, out));
  });

  it('a small tile keeps its name when the room of a delta would push it out', () => {
    const named = { textMode: 'valueAndName', graphMode: 'none' } as const;
    const at = (spec: VisSpec, baseline: number | null) =>
      show(stats([tile(s, { name: 'api', baseline })]), w, 120, 60, { ...spec, ...named });
    const value = (h: Harness) => rest(h).find((x) => x[0] === '129');
    for (const h of [at(out, null), at(there, null)]) {
      expect(texts(h)).toContain('api');
      expect(value(h)).toEqual(value(at(there, 104)));
    }
  });
});

// #423 (VIZ-141, T28-005, T22-023): the drawing of mapped values, whose states and colours the plan has put on the tiles.
describe('mapped stat tiles', () => {
  const state = (s: 'ok' | 'failing' | 'unknown') => ({ role: 'state', state: s }) as const;
  const MAPPINGS = [
    { match: { kind: 'value', value: 1 }, text: 'UP', colour: state('ok') },
    { match: { kind: 'value', value: 0 }, text: 'DOWN', colour: state('failing') },
    { match: { kind: 'range', gte: 5 }, text: 'L'.repeat(64), colour: state('failing') },
    { match: { kind: 'value', value: 4 }, text: 'Phase 4 done' },
  ] as const;
  const FORMAT = {
    unit: { kind: 'none' },
    decimals: null,
    noValue: null,
    mappings: MAPPINGS,
  } as const;
  const keyAt = (i: number): string => `00000000000000a${String(i)}`;
  const at = (value: number, more: Partial<StatTile> = {}, i = 1): StatTile => ({
    key: keyAt(i),
    labels: { job: String(i) },
    name: `job ${String(i)}`,
    value,
    state: null,
    baseline: null,
    anomaly: null,
    spark: null,
    ...more,
  });
  const statOf = (tiles: readonly StatTile[], more: object = {}): VisSpec => ({
    kind: 'stat',
    title: 'T',
    unit: { kind: 'none' },
    fieldFormat: Object.fromEntries(tiles.map((x) => [x.key, FORMAT])),
    ...more,
  });
  const drawn = (tiles: readonly StatTile[], w = 300, h = 160, more: object = {}): Harness =>
    show(
      { kind: 'stats', tiles, coverage: EMPTY_COVERAGE },
      { fromMs: 0, toMs: MIN },
      w,
      h,
      statOf(tiles, more),
    );
  const texts = (h: Harness): string[] =>
    h
      .layer()
      .calls('fillText')
      .map((c) => String(c.args[0]));
  const failing = { state: 'failing', mapped: true } as const;

  it('one text with its glyph, never split into figures and a unit', () => {
    expect(texts(drawn([at(0, failing)]))).toEqual(['■', 'DOWN']);
    expect(texts(drawn([at(4)]))).toEqual(['Phase 4 done']);
    // A mapped Unknown says so by more than its colour; a tile without a value has only its text.
    expect(texts(drawn([at(3, { state: 'unknown', mapped: true })]))).toEqual(['○', '3']);
    expect(texts(drawn([at(NaN, { state: 'unknown' })]))).toEqual(['—']);
  });

  it('a long text shrinks, then ends in "…"; its glyph stays', () => {
    for (const h of [
      drawn([at(5, failing)], 90, 60),
      drawn([at(5, failing), at(5, failing, 2)], 180, 60),
    ]) {
      const all = texts(h).filter((s) => !s.startsWith('job'));
      expect(all.filter((s) => s === '■').length).toBeGreaterThan(0);
      for (const s of all.filter((x) => x !== '■')) expect(s).toMatch(/^L*…$/);
      const last = h.layer().calls('fillText').at(-1);
      expect(Number(last?.args[1]) + 7 * String(last?.args[0]).length).toBeLessThanOrEqual(180);
    }
  });

  it('a text keeps clear of the edges of its tile, or it is not there', () => {
    // The harness's letters are 7 px wide at every size. A tile high enough for a name keeps 12 px, a low one 8.
    for (const [w, height, pad] of [240, 200, 180, 90, 60, 44].flatMap((x) => [
      [x, 80, 12] as const,
      [x, 34, 8] as const,
    ])) {
      const two = [at(5, failing), at(5, failing, 2)];
      const h = drawn(two, w, height, { orientation: 'horizontal' });
      const row = statOf(two, { orientation: 'horizontal' });
      const { rects } = statLayout(row as StatSpec, two, w, height);
      for (const c of h.layer().calls('fillText')) {
        const s = String(c.args[0]);
        if (!s.startsWith('L')) continue;
        expect(Array.from(s).length, `${String(w)}: ${s}`).toBeGreaterThanOrEqual(4);
        const [x, y] = [Number(c.args[1]), Number(c.args[2])];
        const r = rects.find(
          (q) => x >= q.x && x < q.x + q.width && y >= q.y && y < q.y + q.height,
        );
        const from = x - (r?.x ?? Infinity);
        const near = (r?.height ?? 0) < 43 ? 8 : pad;
        expect(from, `${String(w)}: ${s}`).toBeGreaterThanOrEqual(near);
        expect(from + 7 * s.length, `${String(w)}: ${s}`).toBeLessThanOrEqual(
          (r?.width ?? 0) - near,
        );
      }
      expect(texts(h)).not.toContain('…');
    }
  });

  it('a short text that fits whole at 8 px stands there before it goes', () => {
    // 'UP' cannot be cut; the four letters of 'DOWN' take 28 px, beside no glyph.
    for (const [w, height, shown] of [
      // Two tiles of 60 and 52 px; without room for either a wall.
      [124, 80, true],
      [108, 80, true],
      [90, 34, false],
    ] as const) {
      const two = [at(0), at(0, {}, 2)];
      const h = drawn(two, w, height, { orientation: 'horizontal' });
      const row = statOf(two, { orientation: 'horizontal' }) as StatSpec;
      const { rects } = statLayout(row, two, w, height);
      expect(texts(h).includes('DOWN'), String(w)).toBe(shown);
      for (const c of h.layer().calls('fillText'))
        if (c.args[0] === 'DOWN') {
          const x = Number(c.args[1]);
          const r = rects.find((q) => x >= q.x && x < q.x + q.width);
          expect(x - (r?.x ?? Infinity), String(w)).toBeGreaterThanOrEqual(8);
          expect(x - (r?.x ?? Infinity) + 28, String(w)).toBeLessThanOrEqual((r?.width ?? 0) - 8);
        }
    }
  });

  it('one very narrow tile has its glyph alone, inside its edges', () => {
    const h = drawn([at(5, failing)], 50, 200);
    expect(texts(h).filter((s) => s !== '')).toEqual(['■']);
    expect(Number(h.layer().calls('fillText')[0]?.args[1])).toBeGreaterThanOrEqual(12);
    expect(texts(drawn([at(4)], 40, 200)).filter((s) => s !== '')).toEqual([]);
  });

  it('a long text takes no value from the tiles beside it', () => {
    const h = drawn([at(5, failing), at(3, {}, 2)], 180, 80);
    expect(texts(h)).toContain('3');
  });

  it('no value is healthy: an infinite one has neither text nor colour of an open range', () => {
    const h = drawn([at(Infinity)]);
    expect(texts(h).join('')).not.toContain('L');
    expect(h.layer().ops.some((o) => o.fillStyle === themeColours('dark').state.ok)).toBe(false);
  });

  it('a tile that thresholds can’t judge: figures in the text’s colour, a muted line, no ground', () => {
    const c = themeColours('dark');
    const spec = { kind: 'stat', title: 'T', unit: { kind: 'none' } } as const;
    const x = at(2, { colourIndex: 2, unjudged: true });
    expect(groundOf(c, spec, x, true)).toBeNull();
    expect(groundOf(c, spec, { ...x, mappedColour: 0 }, true)).not.toBeNull();
    for (const colourMode of ['background', 'value'] as const) {
      const h = show(
        {
          kind: 'stats',
          tiles: [
            { ...x, spark: { timestamps: Float64Array.of(0, 1), values: Float64Array.of(1, 2) } },
          ],
          coverage: { ...EMPTY_COVERAGE, total: 1, drawn: 1 },
        },
        { fromMs: 0, toMs: 1 },
        300,
        160,
        { ...spec, colourMode },
      );
      const ops = h.layer().ops;
      expect(ops.find((o) => o.op === 'fillText')?.fillStyle).toBe(c.text);
      const inks = [
        ...h
          .layer()
          .calls('addColorStop')
          .map((o) => String(o.args[1])),
        ...h
          .layer()
          .calls('stroke')
          .map((o) => o.strokeStyle)
          .filter((o) => o.startsWith('#')),
      ];
      expect(inks.length).toBeGreaterThan(2);
      expect(inks.some((o) => o.startsWith(c.axisText))).toBe(true);
      const own = lightOf(c, spec, at(2, { colourIndex: 2 }), true);
      expect(inks.some((o) => o.startsWith(own))).toBe(false);
    }
  });

  it('a mapped colour is the ground of its tile alone', () => {
    const c = themeColours('dark');
    const spec = { kind: 'stat', title: 'T', unit: { kind: 'none' } } as const;
    const plain = at(2, { colourIndex: 2 });
    expect(groundOf(c, spec, { ...plain, mappedColour: 0 }, false)).toEqual(
      groundOf(c, spec, { ...plain, colourIndex: 0 }, false),
    );
    expect(lightOf(c, spec, { ...plain, mappedColour: 0 }, false)).toEqual(
      lightOf(c, spec, { ...plain, colourIndex: 0 }, false),
    );
  });
});
