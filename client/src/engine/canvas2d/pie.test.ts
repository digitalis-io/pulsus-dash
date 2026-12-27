/**
 * The pie on Canvas 2D (T22-004, T22-009, #175): `pieLayout`'s wedges (clockwise from 12 o'clock in
 * draw order, CATEGORY_PATTERNS by index, the aggregate's `grid`, never `solid` or `hatch`), the
 * radius, the donut hole, and the drawn frame's summary.
 */
import { describe, expect, it } from 'vitest';
import { EMPTY_COVERAGE, type CategoryRow, type FrameData } from '../../data/frames';
import { harness } from '../../test/engineHarness';
import { CHAR_WIDTH } from '../../test/recordingContext';
import { CATEGORY_PATTERNS } from '../patterns';
import type { PieStyle, VisSpec } from '../api';
import { Canvas2DEngine } from './Canvas2DEngine';
import { blend } from './pieFace';
import { pieLayout } from './pieLayout';
import { themeColours, withAlpha } from './palette';

const k = (n: number): string => n.toString(16).padStart(16, '0');
const row = (n: number, value: number, members: CategoryRow['members'] = null): CategoryRow => ({
  key: members === null ? k(n) : 'other:pie',
  labels: { version: `2.${String(n)}` },
  name: members === null ? `2.${String(n)}` : `other (${String(members.length)})`,
  value,
  state: null,
  baseline: null,
  anomaly: null,
  members,
});

const six = [30, 24, 18, 12, 9, 7].map((v, i) => row(30 + i, v));

describe('unit:pie-layout', () => {
  it('six wedges from 12 o’clock clockwise, sized by value, patterns 0…5', () => {
    const l = pieLayout(six, 136, 136, false, 'clean');
    expect(l.cx).toBe(68);
    expect(l.cy).toBe(68);
    expect(l.r).toBe(60);
    expect(l.inner).toBe(0);
    expect(l.wedges.map((w) => w.pattern)).toEqual(CATEGORY_PATTERNS.slice(0, 6));
    expect(l.wedges[0]?.a0).toBeCloseTo(-Math.PI / 2);
    expect(l.wedges.at(-1)?.a1).toBeCloseTo((3 * Math.PI) / 2);
    expect((l.wedges[0]?.a1 ?? 0) - (l.wedges[0]?.a0 ?? 0)).toBeCloseTo((2 * Math.PI * 30) / 100);
    for (const w of l.wedges) expect(['solid', 'hatch']).not.toContain(w.pattern);
  });

  it('the aggregate takes `grid`; a donut has a hole', () => {
    const members = [1, 2, 3, 4].map((n) => ({ key: k(n), labels: {}, name: String(n), value: 1 }));
    const l = pieLayout([row(36, 90), row(37, 6), row(0, 4, members)], 136, 136, true);
    expect(l.wedges.map((w) => w.pattern)).toEqual(['backDiagonal', 'horizontal', 'grid']);
    expect(l.inner).toBeGreaterThan(0);
    expect(l.inner).toBeLessThan(l.r);
  });
});

describe('unit:pie-draw', () => {
  it('draws one wedge per row and reports the coverage', () => {
    const h = harness(Canvas2DEngine);
    const spec: VisSpec = {
      kind: 'pie',
      title: 'Versions',
      unit: { kind: 'none' },
      donut: false,
      labels: 'percent',
      ghost: false,
      anomaly: false,
    };
    const data: FrameData = {
      kind: 'categories',
      categories: six,
      coverage: { ...EMPTY_COVERAGE, total: 6, drawn: 6 },
    };
    h.frame.setSpec(spec);
    h.frame.setData(data);
    h.frame.setTimeWindow({ fromMs: 0, toMs: 1 });
    h.frame.resize(200, 200, 1);
    h.flush();
    expect(h.a11y.at(-1)).toMatchObject({ kind: 'pie', seriesTotal: 6, seriesShown: 6 });
    // Each wedge is one filled path; the percent labels are drawn on the big wedges.
    const texts = h
      .layer()
      .calls('fillText')
      .map((o) => String(o.args[0]));
    expect(texts).toContain('30 %');
    expect(h.layer().calls('fill').length).toBeGreaterThanOrEqual(6);
  });
});

describe('unit:pie-layout (large values, review r1)', () => {
  it('[1e308, 1e308]: two half wedges, not two empty ones', () => {
    const l = pieLayout([row(30, 1e308), row(31, 1e308)], 136, 136, false);
    for (const w of l.wedges) expect(w.a1 - w.a0).toBeCloseTo(Math.PI);
  });
});

describe('unit:pie-draw styles (T22 §4.2)', () => {
  const spec = (donut: boolean, style?: PieStyle): VisSpec => ({
    kind: 'pie',
    title: 'Versions',
    unit: { kind: 'none' },
    donut,
    ...(style === undefined ? {} : { style }),
    labels: 'percent',
    ghost: false,
    anomaly: false,
  });
  const dataOf = (categories: readonly CategoryRow[]): FrameData => ({
    kind: 'categories',
    categories,
    coverage: { ...EMPTY_COVERAGE, total: categories.length, drawn: categories.length },
  });
  const draw = (
    s: VisSpec,
    o: {
      rows?: readonly CategoryRow[];
      patterns?: boolean;
      forced?: boolean;
      size?: number;
      selected?: string;
    } = {},
  ) => {
    const h = harness(Canvas2DEngine, {
      patterns: () => o.patterns ?? false,
      media: (q) => o.forced === true && q === '(forced-colors: active)',
    });
    h.frame.setSpec(s);
    h.frame.setData(dataOf(o.rows ?? six));
    h.frame.setTimeWindow({ fromMs: 0, toMs: 1 });
    h.frame.resize(o.size ?? 260, o.size ?? 260, 1);
    if (o.selected !== undefined) {
      h.frame.setSelection({ keys: [o.selected], fromMs: null, toMs: null });
    }
    h.flush();
    return h.layer();
  };
  const colours = themeColours('dark');
  const texts = (c: ReturnType<typeof draw>): string[] =>
    c.calls('fillText').map((x) => String(x.args[0]));
  const STYLES: readonly PieStyle[] = ['clean', 'dial', 'raised', '3d'];

  it('no style named is a dial', () => {
    expect(draw(spec(true)).ops).toEqual(draw(spec(true, 'dial')).ops);
    expect(draw(spec(true)).ops).not.toEqual(draw(spec(true, 'clean')).ops);
  });

  it('every style draws a donut and a full pie, six parts, one, and a tiny one, at any size', () => {
    for (const style of STYLES) {
      for (const donut of [true, false]) {
        for (const size of [20, 40, 90, 260, 600]) {
          for (const rows of [six, [row(1, 5)], [row(1, 97), row(2, 2.7), row(3, 0.3)]]) {
            const c = draw(spec(donut, style), { rows, size });
            expect(c.calls('fill').length).toBeGreaterThanOrEqual(rows.length);
            const numbers = c.ops
              .filter((x) => ['arc', 'ellipse', 'lineTo', 'moveTo'].includes(x.op))
              .flatMap((x) => x.args.filter((v) => typeof v === 'number'));
            expect(numbers.every((v) => Number.isFinite(v))).toBe(true);
            const radii = c.calls('arc').map((x) => Number(x.args[2]));
            expect(radii.every((r) => r >= 0)).toBe(true);
          }
        }
      }
    }
  });

  it('the percent is written on every wedge with room; the total in the hole but of 3d', () => {
    for (const style of STYLES) {
      const c = draw(spec(true, style));
      expect(texts(c), style).toContain('30 %');
      expect(texts(c).includes('total'), style).toBe(style !== '3d');
      expect(texts(draw(spec(false, style))), style).not.toContain('total');
    }
  });

  it('a donut labels its wedges with their percent, whatever `labels` names', () => {
    const t = texts(draw({ ...spec(true), labels: 'value' } as VisSpec));
    expect(t).toContain('30 %');
    expect(t).not.toContain('30');
  });

  it('a thin aggregate carries no outside label (the legend names it)', () => {
    const members = [1, 2, 3].map((n) => ({ key: k(n), labels: {}, name: String(n), value: 0 }));
    const t = texts(draw(spec(true), { rows: [row(36, 90), row(37, 10), row(0, 0, members)] }));
    expect(t.some((x) => x.startsWith('other'))).toBe(false);
  });

  it('a label never leaves its part: a small ring has one only where it fits', () => {
    for (const style of STYLES) {
      for (const donut of [true, false]) {
        for (let size = 40; size <= 200; size += 4) {
          const l = pieLayout(six, size, size, donut, style);
          for (const x of draw(spec(donut, style), { size }).calls('fillText')) {
            const text = String(x.args[0]);
            if (!text.endsWith('%')) continue;
            for (const side of [-1, 1]) {
              const dx = Number(x.args[1]) + (side * CHAR_WIDTH * text.length) / 2 - l.cx;
              const rad = Math.hypot(dx, (Number(x.args[2]) - l.cy) / l.squash);
              expect(rad, `${style} ${String(size)} ${text}`).toBeLessThan(l.r);
              expect(rad, `${style} ${String(size)} ${text}`).toBeGreaterThan(donut ? l.inner : -1);
            }
          }
        }
      }
    }
  });

  it('the largest part has its label where a smaller one has: along the ring when not in the middle', () => {
    for (const style of STYLES) {
      for (let size = 150; size <= 300; size += 10) {
        const t = texts(draw(spec(true, style), { size })).filter((x) => x.endsWith('%'));
        if (t.length > 0) expect(t, `${style} ${String(size)}`).toContain('30 %');
      }
    }
  });

  it('a dial writes on its light in the text colour, and has a scale from a radius of 44 px', () => {
    const c = draw(spec(true));
    expect(c.calls('fillText').find((x) => x.args[0] === '30 %')?.fillStyle).toBe(colours.text);
    const marks = (x: typeof c): number =>
      x.calls('stroke').filter((s) => s.strokeStyle === colours.axisText).length;
    expect(marks(c)).toBe(100);
    expect(marks(draw(spec(true), { size: 100 }))).toBe(0);
  });

  it('the other styles write in text-on-tint', () => {
    for (const style of ['clean', 'raised', '3d'] as const) {
      const c = draw(spec(true, style));
      expect(c.calls('fillText').find((x) => x.args[0] === '30 %')?.fillStyle).toBe(
        colours.textOnTint,
      );
    }
  });

  it('a raised or tilted ring casts one shadow, of the whole ring, inside the canvas', () => {
    for (const style of ['raised', '3d'] as const) {
      const cast = draw(spec(true, style))
        .calls('fill')
        .filter((x) => x.shadowBlur > 0);
      expect(cast, style).toHaveLength(1);
      const [x = 0, , w = 0] = cast[0]?.path ?? [];
      const dx = cast[0]?.transform[4] ?? 0;
      const blur = cast[0]?.shadowBlur ?? 0;
      expect(x + dx - blur, style).toBeGreaterThanOrEqual(0);
      expect(x + dx + w + blur, style).toBeLessThanOrEqual(260);
    }
  });

  it('a seam is 1.5 px, and at most a third of a tiny part beside it; one part has none', () => {
    for (const style of ['raised', '3d'] as const) {
      const seams = (rows: readonly CategoryRow[]): number[] =>
        draw(spec(true, style), { rows })
          .calls('stroke')
          .filter((x) => x.strokeStyle === colours.background)
          .map((x) => x.lineWidth);
      expect(seams(six), style).toEqual([1.5, 1.5, 1.5, 1.5, 1.5, 1.5]);
      const tiny = seams([row(1, 97), row(2, 2.7), row(3, 0.3)]);
      expect(tiny[1], style).toBe(1.5);
      expect(tiny[2], style).toBeLessThan(0.8);
      expect(tiny[0], style).toBeLessThan(0.8);
      expect(seams([row(1, 5)]), style).toEqual([]);
    }
  });

  it('a part’s given colour is drawn', () => {
    const rows = [{ ...row(1, 3), colourIndex: 4 }, row(2, 1)];
    const stops = draw(spec(true, 'clean'), { rows })
      .calls('fill')
      .flatMap((x) => x.stops ?? []);
    expect(stops.map((x) => x[1])).toContain(colours.series[4]);
  });

  it('a selection dims the others toward the panel, opaque', () => {
    const c = draw(spec(true, 'clean'), { selected: k(30) });
    const mids = c.calls('fill').map((x) => x.stops?.[1]?.[1]);
    expect(mids[0]).toBe(colours.series[6]);
    expect(mids[1]).toBe(blend(colours.series[7] ?? '', colours.background, colours.dimmed));
    expect(c.calls('fill').every((x) => x.globalAlpha === 1)).toBe(true);
  });

  it('under the patterns preference a label keeps its chip', () => {
    for (const style of STYLES) {
      const c = draw(spec(false, style), { patterns: true });
      expect(c.calls('fillText').find((x) => x.args[0] === '30 %')?.fillStyle).toBe(colours.text);
      expect(
        c.calls('fillRect').some((x) => x.fillStyle === withAlpha(colours.chip, 0.85)),
        style,
      ).toBe(true);
    }
  });

  it('forced colours draw every style alike: flat, level, no gradient and no shadow', () => {
    const plain = draw(spec(true, 'clean'), { forced: true });
    expect(plain.calls('createLinearGradient')).toEqual([]);
    expect(plain.calls('fill').every((x) => x.shadowBlur === 0)).toBe(true);
    for (const style of STYLES) {
      expect(draw(spec(true, style), { forced: true }).ops, style).toEqual(plain.ops);
    }
  });
});
