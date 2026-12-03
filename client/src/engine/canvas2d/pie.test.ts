/**
 * The pie on Canvas 2D (T22-004, T22-009, #175): `pieLayout`'s wedges (clockwise from 12 o'clock in
 * draw order, CATEGORY_PATTERNS by index, the aggregate's `grid`, never `solid` or `hatch`), the
 * radius, the donut hole, and the drawn frame's summary.
 */
import { describe, expect, it } from 'vitest';
import { EMPTY_COVERAGE, type CategoryRow, type FrameData } from '../../data/frames';
import { harness } from '../../test/engineHarness';
import { CATEGORY_PATTERNS } from '../patterns';
import type { VisSpec } from '../api';
import { Canvas2DEngine } from './Canvas2DEngine';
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
    const l = pieLayout(six, 136, 136, false);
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
    h.frame.resize(136, 136, 1);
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

describe('unit:pie-draw finish (T22 §4.2)', () => {
  const spec = (donut: boolean): VisSpec => ({
    kind: 'pie',
    title: 'Versions',
    unit: { kind: 'none' },
    donut,
    labels: 'percent',
    ghost: false,
    anomaly: false,
  });
  const data: FrameData = {
    kind: 'categories',
    categories: six,
    coverage: { ...EMPTY_COVERAGE, total: 6, drawn: 6 },
  };
  const draw = (donut: boolean, patterns: boolean, size = 240) => {
    const h = harness(Canvas2DEngine, { patterns: () => patterns });
    h.frame.setSpec(spec(donut));
    h.frame.setData(data);
    h.frame.setTimeWindow({ fromMs: 0, toMs: 1 });
    h.frame.resize(size, size, 1);
    h.flush();
    return h;
  };
  const colours = themeColours('dark');

  it('labels sit on the fill in text-on-tint; seams of the ground part the wedges', () => {
    const h = draw(false, false);
    const label = h
      .layer()
      .calls('fillText')
      .find((o) => o.args[0] === '30 %');
    expect(label?.fillStyle).toBe(colours.textOnTint);
    // No chip behind a label.
    expect(
      h
        .layer()
        .calls('fillRect')
        .filter((o) => o.fillStyle !== colours.background),
    ).toEqual([]);
    const seams = h
      .layer()
      .calls('stroke')
      .filter((o) => o.strokeStyle === colours.background);
    expect(seams).toHaveLength(6);
    expect(seams.every((o) => o.lineWidth === 1.5)).toBe(true);
  });

  it('under the patterns preference a label keeps its chip', () => {
    const h = draw(false, true);
    const label = h
      .layer()
      .calls('fillText')
      .find((o) => o.args[0] === '30 %');
    expect(label?.fillStyle).toBe(colours.text);
    expect(
      h
        .layer()
        .calls('fillRect')
        .some((o) => o.fillStyle === withAlpha(colours.chip, 0.85)),
    ).toBe(true);
  });

  it('a donut labels its wedges with their percent, whatever `labels` names', () => {
    const h = harness(Canvas2DEngine, { patterns: () => false });
    h.frame.setSpec({ ...spec(true), labels: 'value' } as VisSpec);
    h.frame.setData(data);
    h.frame.setTimeWindow({ fromMs: 0, toMs: 1 });
    h.frame.resize(240, 240, 1);
    h.flush();
    const t = h
      .layer()
      .calls('fillText')
      .map((o) => String(o.args[0]));
    expect(t).toContain('30 %');
    expect(t).not.toContain('30');
  });

  it('a thin aggregate carries no outside label (the legend names it)', () => {
    const members = [1, 2, 3].map((n) => ({ key: k(n), labels: {}, name: String(n), value: 0 }));
    const h = harness(Canvas2DEngine, { patterns: () => false });
    h.frame.setSpec(spec(true));
    h.frame.setData({
      kind: 'categories',
      categories: [row(36, 90), row(37, 10), row(0, 0, members)],
      coverage: { ...EMPTY_COVERAGE, total: 5, drawn: 5 },
    });
    h.frame.setTimeWindow({ fromMs: 0, toMs: 1 });
    h.frame.resize(240, 240, 1);
    h.flush();
    const t = h
      .layer()
      .calls('fillText')
      .map((o) => String(o.args[0]));
    expect(t.some((x) => x.startsWith('other'))).toBe(false);
  });

  it('the donut’s hole holds the total and its caption', () => {
    const t = draw(true, false)
      .layer()
      .calls('fillText')
      .map((o) => String(o.args[0]));
    expect(t).toContain('100');
    expect(t).toContain('total');
  });
});
