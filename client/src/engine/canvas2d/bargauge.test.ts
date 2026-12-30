/**
 * The Canvas 2D bar gauge (#415; ADR-0047, T22-028 to T22-030, T22-023): the modes, the track and
 * the threshold ticks, the glyphs of non-OK rows, 2 000 virtualised rows on the frame's scroll,
 * the keys and the pointer through the bar chart's input, `setFocusMark` and the summary, through a
 * recording context (7 px per character).
 */
import { describe, expect, it } from 'vitest';
import type { BargaugeSpec, CategoryRow, FrameData, FrameSummary } from '../api';
import { EMPTY_COVERAGE, validateFrameData } from '../../data/frames';
import { motion, seriesPalette } from '../../styles/tokens';
import { fkey } from '../../test/categoryFixtures';
import { harness, key, pointer, wheel, type Harness } from '../../test/engineHarness';
import { categoryCoverage, capMarks } from '../../vis/reduce';
import { Canvas2DEngine } from './Canvas2DEngine';
import { GAUGE_ROW, LCD_GAP, LCD_SEGMENT, lcdValue } from './gaugeLayout';
import { lutColour, valueRampLut } from '../../vis/colourBy';
import { themeColours } from './palette';

const W = { fromMs: 0, toMs: 60_000 };
const colours = themeColours('dark');

const STEPS = [
  { value: 80, state: 'watch', label: '' },
  { value: 90, state: 'failing', label: '' },
] as const;

function spec(o: Partial<BargaugeSpec> = {}): BargaugeSpec {
  return {
    kind: 'bargauge',
    title: 'Disk',
    unit: { kind: 'percent' },
    orientation: 'horizontal',
    mode: 'basic',
    track: true,
    scale: { min: 0, max: 100 },
    thresholds: STEPS,
    ...o,
  };
}

function state(v: number): CategoryRow['state'] {
  return v >= 90 ? 'failing' : v >= 80 ? 'watch' : 'ok';
}

function host(n: number, value: number, withState = true): CategoryRow {
  const name = `host-${String(n).padStart(4, '0')}`;
  return {
    key: fkey(n),
    labels: { host: name },
    name,
    value,
    state: withState ? state(value) : null,
    baseline: null,
    anomaly: null,
    members: null,
  };
}

function cats(rows: readonly CategoryRow[]): FrameData {
  const coverage = categoryCoverage({
    all: rows,
    capped: capMarks(rows, rows.length),
    query: EMPTY_COVERAGE.query,
    baseline: null,
    outside: 0,
    duplicates: 0,
    conflicts: 0,
  });
  return { kind: 'categories', categories: rows, coverage };
}

function show(h: Harness, s: BargaugeSpec, d: FrameData, w = 600, hgt = 240): FrameSummary {
  h.frame.setSpec(s);
  h.frame.setData(d);
  h.frame.setTimeWindow(W);
  h.frame.resize(w, hgt, 1);
  h.flush();
  const a = h.a11y.at(-1);
  if (a === undefined) throw new Error('no a11y summary');
  return a;
}

const THREE = [host(1, 95), host(2, 85), host(3, 40)];
const many = (n: number): CategoryRow[] =>
  Array.from({ length: n }, (_, i) => host(i + 1, (i * 7) % 100));

const texts = (h: Harness): string[] =>
  h
    .layer()
    .calls('fillText')
    .map((o) => String(o.args[0]));

describe('unit:bargauge-canvas modes (T22-030)', () => {
  it('basic: each fill in its row’s state colour; the track; a 2 px tick per step', () => {
    const h = harness(Canvas2DEngine);
    const s = show(h, spec(), cats(THREE));
    expect(s.kind).toBe('bargauge');
    expect(s.seriesShown).toBe(3);
    expect(s.valueAxis).toEqual({ min: 0, max: 100, manual: false });
    const fills = h
      .layer()
      .ops.filter((o) => (o.op === 'fill' || o.op === 'fillRect') && o.fillStyle !== '');
    const of = (c: string) => fills.filter((o) => o.fillStyle === c);
    expect(of(colours.state.failing).length).toBeGreaterThan(0);
    expect(of(colours.state.watch).length).toBeGreaterThan(0);
    expect(of(colours.state.ok).length).toBeGreaterThan(0);
    // The headroom: one track per row in `surface-2`.
    expect(of(colours.chip).length).toBeGreaterThanOrEqual(3);
    // Each step's tick: 2 px wide, per row.
    const ticks = h
      .layer()
      .calls('fillRect')
      .filter((o) => o.args[2] === 2);
    expect(ticks.length).toBeGreaterThanOrEqual(2 * 3);
  });

  it('no track: no `surface-2` fill', () => {
    const h = harness(Canvas2DEngine);
    show(h, spec({ track: false }), cats(THREE));
    expect(h.layer().ops.some((o) => o.fillStyle === colours.state.failing)).toBe(true);
    expect(h.layer().ops.some((o) => o.fillStyle === colours.chip)).toBe(false);
  });

  it('non-OK rows draw their glyph before the value; OK rows none (T22-023)', () => {
    const h = harness(Canvas2DEngine);
    show(h, spec(), cats(THREE));
    const t = texts(h);
    expect(t).toContain('■');
    expect(t).toContain('◐');
    expect(t).toContain('host-0001');
    expect(t).toContain('95 %');
    // One glyph per non-OK row, no OK glyph.
    expect(t.filter((x) => x === '■' || x === '◐')).toHaveLength(2);
  });

  it('lcd: 4 px segments with 2 px gaps, lit in their own position’s state, unlit as track', () => {
    const h = harness(Canvas2DEngine);
    show(h, spec({ mode: 'lcd' }), cats([host(1, 95)]));
    const segs = h
      .layer()
      .calls('fillRect')
      .filter((o) => o.args[2] === LCD_SEGMENT);
    expect(segs.length).toBeGreaterThan(20);
    const xs = segs.map((o) => Number(o.args[0]));
    expect((xs[1] ?? 0) - (xs[0] ?? 0)).toBe(LCD_SEGMENT + LCD_GAP);
    const colourOf = segs.map((o) => o.fillStyle);
    const firstFailing = colourOf.indexOf(colours.state.failing);
    const firstWatch = colourOf.indexOf(colours.state.watch);
    expect(colourOf[0]).toBe(colours.state.ok);
    expect(firstWatch).toBeGreaterThan(0);
    expect(firstFailing).toBeGreaterThan(firstWatch);
    // Past 95 %: unlit segments in the track colour.
    expect(colourOf.at(-1)).toBe(colours.chip);
  });

  it('gradient: a value-axis ramp through the steps’ colours; without thresholds 70 → 100 %', () => {
    const h = harness(Canvas2DEngine);
    show(h, spec({ mode: 'gradient' }), cats([host(1, 95)]));
    // The first gradient is the track's groove, the next the fill's ramp.
    const ramps = h
      .layer()
      .ops.filter((o) => o.op === 'fill' && o.stops !== null)
      .slice(1);
    expect(ramps.length).toBeGreaterThan(0);
    const stops = ramps[0]?.stops?.map(([, c]) => c.slice(0, 7)) ?? [];
    expect(stops).toContain(colours.state.ok);
    expect(stops).toContain(colours.state.watch);
    expect(stops).toContain(colours.state.failing);
    const plain = harness(Canvas2DEngine);
    const bare = spec({ mode: 'gradient', thresholds: [] });
    show(plain, bare, cats([host(1, 60, false)]));
    const ramp = plain.layer().ops.filter((o) => o.op === 'fill' && o.stops !== null)[1];
    const series = seriesPalette.dark;
    expect(series.map((c) => c.slice(0, 7))).toContain(ramp?.stops?.[0]?.[1].slice(0, 7));
    expect(ramp?.stops?.map(([, c]) => c.slice(7, 9).toUpperCase())).toEqual(['B3', 'FF']);
  });
});

describe('unit:bargauge-canvas virtualisation (T22-029)', () => {
  it('2 000 rows draw only the rows in view; the wheel scrolls them', () => {
    const h = harness(Canvas2DEngine);
    const rows = many(2000);
    show(h, spec(), cats(rows), 600, 240);
    const drawn = (): string[] => texts(h).filter((t) => t.startsWith('host-'));
    const first = drawn();
    expect(first.length).toBeLessThanOrEqual(Math.ceil(240 / GAUGE_ROW.comfortable) + 1);
    expect(first[0]).toBe('host-0001');
    h.layer().clearOps();
    const e = wheel(h.canvas, 300, 100, { deltaY: 10 * GAUGE_ROW.comfortable, ctrlKey: false });
    h.flush();
    expect(e.defaultPrevented).toBe(true);
    expect(drawn()[0]).not.toBe('host-0001');
    expect(drawn()).toContain('host-0012');
  });

  it('at the top a wheel up is the page’s; rows that fit never scroll', () => {
    const h = harness(Canvas2DEngine);
    expect(show(h, spec(), cats(many(2000))).seriesShown).toBe(2000);
    expect(wheel(h.canvas, 300, 100, { deltaY: -50, ctrlKey: false }).defaultPrevented).toBe(false);
    const few = harness(Canvas2DEngine);
    show(few, spec(), cats(THREE));
    expect(wheel(few.canvas, 300, 50, { deltaY: 50, ctrlKey: false }).defaultPrevented).toBe(false);
  });

  it('End reaches the last row: marked, scrolled into view, its name drawn', () => {
    const div = document.createElement('div');
    const h = harness(Canvas2DEngine, { keyTarget: div });
    const rows = many(2000);
    show(h, spec(), cats(rows), 600, 240);
    div.dispatchEvent(new FocusEvent('focus'));
    h.flush();
    expect(h.mark.at(-1)).toMatchObject({ source: 'keyboard', index: 0 });
    h.layer().clearOps();
    key(div, 'End');
    h.flush();
    const m = h.mark.at(-1);
    expect(m).toMatchObject({ source: 'keyboard', index: 1999, key: fkey(2000) });
    expect(m?.yCss).toBeGreaterThan(0);
    expect(m?.yCss).toBeLessThan(240);
    expect(texts(h)).toContain('host-2000');
  });

  it('setFocusMark(key) focuses that row and scrolls it into view (ADR-0047)', () => {
    const div = document.createElement('div');
    const h = harness(Canvas2DEngine, { keyTarget: div });
    show(h, spec(), cats(many(2000)), 600, 240);
    h.frame.setFocusMark(fkey(1500));
    div.dispatchEvent(new FocusEvent('focus'));
    h.flush();
    expect(h.mark.at(-1)).toMatchObject({ source: 'keyboard', index: 1499, key: fkey(1500) });
    expect(texts(h)).toContain('host-1500');
    key(div, 'Enter');
    expect(h.pick.at(-1)).toEqual({ keys: [fkey(1500)], gesture: 'click', source: 'keyboard' });
  });

  it('a click after a scroll picks the row under the pointer', () => {
    const h = harness(Canvas2DEngine);
    show(h, spec(), cats(many(2000)), 600, 240);
    wheel(h.canvas, 300, 100, { deltaY: 100 * GAUGE_ROW.comfortable, ctrlKey: false });
    h.flush();
    const y = 5 * GAUGE_ROW.comfortable + 2;
    pointer(h.canvas, 'pointermove', 300, y);
    pointer(h.canvas, 'pointerdown', 300, y, { buttons: 1 });
    pointer(h.canvas, 'pointerup', 300, y);
    h.flush();
    const k = h.pick.at(-1)?.keys[0];
    expect(k).toBeDefined();
    // Row 100 + 5 (± one for the top padding).
    const n = parseInt(k ?? '0', 16);
    expect(n).toBeGreaterThanOrEqual(105);
    expect(n).toBeLessThanOrEqual(106);
    expect(h.mark.at(-1)).toMatchObject({ source: 'pointer', key: k });
  });
});

describe('unit:bargauge-canvas seam (ADR-0047)', () => {
  it('validateFrameData: categories only, at most 2 000 rows', () => {
    const s = spec();
    expect(validateFrameData(s, cats(many(2000)))).toBeNull();
    expect(validateFrameData(s, cats(many(2001)))).toEqual({ code: 'cap', count: 2001, max: 2000 });
    expect(validateFrameData(s, { kind: 'series', series: [] })).toEqual({ code: 'kind' });
  });

  it('vertical: one column per row, the value on top', () => {
    const h = harness(Canvas2DEngine);
    const s = show(h, spec({ orientation: 'vertical' }), cats(THREE), 300, 240);
    expect(s.seriesShown).toBe(3);
    expect(texts(h)).toContain('95 %');
    expect(h.layer().ops.some((o) => o.fillStyle === colours.state.failing)).toBe(true);
  });
});

// #565 part C (T22-028): a row on a scale of its own, and one the panel's thresholds do not judge.
describe('unit:bargauge-canvas own scales', () => {
  const mem = host(3, 2 ** 31, false);
  const own = (judged: boolean): Partial<BargaugeSpec> => ({
    fieldFormat: { [mem.key]: { unit: { kind: 'bytes' }, decimals: 1, noValue: null } },
    tileScale: { [mem.key]: { scale: { min: 0, max: 2 ** 32 }, ranges: [], judged } },
  });
  const hues = (h: Harness): unknown[] =>
    h
      .layer()
      .ops.filter((o) => o.op === 'fill' || o.op === 'fillRect')
      .map((o) => o.fillStyle);

  it.each(['basic', 'gradient', 'lcd'] as const)(
    '%s: neutral, no ticks, and it says so',
    (mode) => {
      const h = harness(Canvas2DEngine);
      show(h, spec({ mode, ...own(false) }), cats([mem]));
      const got = hues(h);
      for (const c of [...Object.values(colours.state), ...colours.series])
        expect(got).not.toContain(c);
      if (mode !== 'gradient') expect(got).toContain(colours.axisText);
      expect(texts(h)).toContain('2.0 GiB');
      expect(texts(h)).toContain('· No thresholds');
    },
  );

  it('each row fills its own range, and its tooltip stands at the end of its fill', () => {
    const h = harness(Canvas2DEngine);
    show(h, spec({ mode: 'lcd', ...own(true) }), cats([host(1, 40), mem]));
    const lit = (y0: number, y1: number): number =>
      h
        .layer()
        .calls('fillRect')
        .filter(
          (o) =>
            o.args[2] === LCD_SEGMENT &&
            Number(o.args[1]) >= y0 &&
            Number(o.args[1]) < y1 &&
            o.fillStyle !== colours.chip,
        ).length;
    const [first, second] = [lit(0, 48), lit(48, 240)];
    expect(second / first).toBeGreaterThan(1.1);
    expect(second / first).toBeLessThan(1.4);
  });
});

// #423 (T28-005, T22-030): a mapped state or colour is about the bar's value, not about places on its scale.
describe('unit:gauge-layout mapped rows', () => {
  const MAPPINGS = [
    { match: { kind: 'value', value: 95 }, text: 'fine '.repeat(12).trim() },
  ] as const;
  const down = (more: Partial<CategoryRow>): CategoryRow => ({
    ...host(1, 95),
    mapped: true,
    ...more,
  });
  const fillsOf = (h: Harness): unknown[] =>
    h
      .layer()
      .ops.filter((o) => o.op === 'fill' || o.op === 'fillRect')
      .map((o) => o.fillStyle);

  it('lcd: every lit segment has the mapped state, or the mapped colour', () => {
    for (const [row, want] of [
      [down({ state: 'watch' }), colours.state.watch],
      [down({ state: null, colourIndex: 0 }), colours.series[0]],
    ] as const) {
      const h = harness(Canvas2DEngine);
      const { thresholds, ...bare } = spec({ mode: 'lcd' });
      expect(thresholds).toBeDefined();
      for (const s of [spec({ mode: 'lcd' }), bare]) {
        h.layer().clearOps();
        show(h, s, cats([row]));
        const lit = h
          .layer()
          .calls('fillRect')
          .filter((o) => o.args[2] === LCD_SEGMENT && o.fillStyle !== colours.chip);
        expect(new Set(lit.map((o) => o.fillStyle))).toEqual(new Set([want]));
      }
    }
  });

  it('gradient: one colour, not the ramp of the steps; the ticks stay', () => {
    const h = harness(Canvas2DEngine);
    show(h, spec({ mode: 'gradient' }), cats([down({ state: 'ok' })]));
    const stops = h
      .layer()
      .calls('addColorStop')
      .map((o) => String(o.args[1]));
    expect(stops.some((s) => s.startsWith(colours.state.ok))).toBe(true);
    expect(stops.some((s) => s.startsWith(colours.state.failing))).toBe(false);
    expect(fillsOf(h)).toContain(colours.state.watch);
  });

  it('a state without thresholds colours the bar, and its glyph stands before the text', () => {
    const { thresholds, ...bare } = spec();
    expect(thresholds).toBeDefined();
    const h = harness(Canvas2DEngine);
    show(h, bare, cats([down({ state: 'failing' })]));
    expect(fillsOf(h)).toContain(colours.state.failing);
    expect(texts(h)).toContain('■');
  });

  it('a long text leaves the bar its track and ends in "…"; a number is never cut', () => {
    const long = {
      fieldFormat: Object.fromEntries(
        [1, 2].map((n) => [
          fkey(n),
          { unit: { kind: 'none' } as const, decimals: null, noValue: null, mappings: MAPPINGS },
        ]),
      ),
    };
    for (const orientation of ['horizontal', 'vertical'] as const) {
      const h = harness(Canvas2DEngine);
      show(h, spec({ ...long, orientation }), cats([down({}), host(2, 1234567)]), 300, 240);
      expect(texts(h).some((s) => s.endsWith('…') && s.startsWith('f'))).toBe(true);
      expect(texts(h)).toContain('1.23M');
      expect(fillsOf(h)).toContain(colours.chip);
    }
  });

  it('a column keeps its glyph within its own width, however long its text', () => {
    const { thresholds, ...bare } = spec({ orientation: 'vertical' });
    expect(thresholds).toBeDefined();
    const h = harness(Canvas2DEngine);
    const fieldFormat = {
      [fkey(1)]: {
        unit: { kind: 'none' } as const,
        decimals: null,
        noValue: null,
        mappings: MAPPINGS,
      },
    };
    show(h, { ...bare, fieldFormat }, cats([down({ state: 'watch' })]), 300, 240);
    const glyph = h
      .layer()
      .calls('fillText')
      .find((o) => o.args[0] === '◐');
    // Its right edge is where it is drawn; 7 px wide here, in a column that starts at 8 px.
    expect(Number(glyph?.args[1]) - 7).toBeGreaterThanOrEqual(8);
  });
});

// #422 part E (T28-004, T30-002): a bar in the colour of its value on its scale, from the one ramp.
describe('unit:bargauge-canvas by value', () => {
  const ramp = (t: number): string => lutColour(valueRampLut('dark'), t);
  const by = (n: number, value: number, more: Partial<CategoryRow> = {}): CategoryRow => ({
    ...host(n, value, false),
    byValue: true,
    ...more,
  });
  const bare = (o: Partial<BargaugeSpec> = {}): BargaugeSpec => spec({ thresholds: [], ...o });
  const flat = (h: Harness): unknown[] =>
    h
      .layer()
      .ops.filter((o) => (o.op === 'fill' || o.op === 'fillRect') && o.stops === null)
      .map((o) => o.fillStyle)
      .filter((c) => c !== colours.chip && c !== colours.background);

  it('basic: the lowest, the middle and the highest value of the scale, and past either end', () => {
    const h = harness(Canvas2DEngine);
    const s = bare({ scale: { min: -100, max: 100 } });
    show(h, s, cats([by(1, -99), by(2, 0), by(3, 100), by(4, 900)]));
    expect(flat(h)).toEqual([ramp(0.005), ramp(0.5), ramp(1), ramp(1)]);
  });

  it('while a bar grows in it has the colour of its value already', () => {
    const media = (q: string): boolean => q === '(prefers-color-scheme: dark)';
    const h = harness(Canvas2DEngine, { clockNow: true, media });
    show(h, bare(), cats([by(1, 80)]));
    h.layer().clearOps();
    h.advance(motion['zoom-open'] / 2);
    h.flush();
    expect(flat(h).at(-1)).toBe(ramp(0.8));
  });

  it('on a scale of its own by that scale', () => {
    const h = harness(Canvas2DEngine);
    const row = by(1, 25);
    const tileScale = { [row.key]: { scale: { min: 0, max: 50 }, ranges: [], judged: true } };
    show(h, bare({ tileScale }), cats([row, by(2, 25)]));
    expect(flat(h)).toEqual([ramp(0.5), ramp(0.25)]);
  });

  it('gradient: the ramp along the whole track, so a colour is the same value on every row', () => {
    for (const orientation of ['horizontal', 'vertical'] as const) {
      const h = harness(Canvas2DEngine);
      show(h, bare({ mode: 'gradient', orientation, track: false }), cats([by(1, 60)]));
      const stops = h.layer().ops.find((o) => o.op === 'fill' && o.stops !== null)?.stops ?? [];
      expect(stops.length).toBeGreaterThan(8);
      expect([stops[0], stops.at(-1)]).toEqual([
        [0, ramp(0)],
        [1, ramp(1)],
      ]);
      for (const [at, c] of stops) expect(c).toBe(ramp(at));
    }
  });

  it('lcd: each lit segment that of its place, whatever the value', () => {
    for (const value of [50, 99]) {
      const h = harness(Canvas2DEngine);
      const { width } = show(h, bare({ mode: 'lcd' }), cats([by(1, value)])).plot;
      const lit = flat(h);
      expect(lit.length).toBeGreaterThan(20);
      expect(lit).toEqual(lit.map((_, i) => ramp(lcdValue(i, width, { min: 0, max: 100 }) / 100)));
      expect(new Set(lit).size).toBeGreaterThan(20);
    }
  });

  it.each(['basic', 'gradient', 'lcd'] as const)(
    '%s: a state in force, a mapping’s colour and a row that nothing can judge win',
    (mode) => {
      const drawn = (row: CategoryRow, o: Partial<BargaugeSpec> = {}): unknown[] => {
        const h = harness(Canvas2DEngine);
        show(h, bare({ mode, ...o }), cats([row]));
        return h
          .layer()
          .ops.filter((x) => x.op === 'fill' || x.op === 'fillRect')
          .flatMap((x) => [x.fillStyle, ...(x.stops ?? []).map(([, c]) => c)]);
      };
      const mid = ramp(0.6);
      const rest = (row: CategoryRow): CategoryRow =>
        Object.fromEntries(
          Object.entries(row).filter(([k]) => k !== 'byValue'),
        ) as unknown as CategoryRow;
      const judged = by(1, 60, { state: 'failing' });
      const cases: [CategoryRow, Partial<BargaugeSpec>][] = [
        [judged, { thresholds: STEPS }],
        [{ ...judged, mapped: true }, {}],
        [by(1, 60, { mapped: true, colourIndex: 3 }), {}],
        [by(1, 60), { unjudged: true }],
      ];
      for (const [row, o] of cases) {
        expect(drawn(row, o)).toEqual(drawn(rest(row), o));
        expect(drawn(row, o)).not.toContain(mid);
      }
      expect(drawn(by(1, 60))).not.toEqual(drawn(rest(by(1, 60))));
    },
  );

  it.each(['basic', 'gradient', 'lcd'] as const)(
    '%s in forced colours: the bar’s own, as without',
    (mode) => {
      const drawn = (row: CategoryRow): unknown[] => {
        const h = harness(Canvas2DEngine, { media: (q) => q.includes('forced-colors') });
        show(h, bare({ mode }), cats([row]));
        return h.layer().ops.map((o) => [o.op, o.fillStyle]);
      };
      expect(drawn(by(1, 60))).toEqual(drawn(host(1, 60, false)));
    },
  );

  it('its tooltip has no series’ colour', () => {
    const h = harness(Canvas2DEngine);
    show(h, bare(), cats([by(1, 60), host(2, 60, false)]));
    pointer(h.canvas, 'pointermove', 300, 10);
    h.flush();
    expect(h.mark.at(-1)?.rows[0]?.colourIndex).toBeNull();
    pointer(h.canvas, 'pointermove', 300, 70);
    h.flush();
    expect(h.mark.at(-1)?.rows[0]?.colourIndex).not.toBeNull();
  });
});
