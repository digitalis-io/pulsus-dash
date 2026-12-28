import { describe, expect, it } from 'vitest';
import { identityKey } from '../data/rangeStore';
import { chunkable, coarseStep, ladderOf, planRangeView, usesRangeMacro } from './rangeView';

const H = 3_600_000;
const B = 3_840_000;

const plan = (
  fromMs: number,
  toMs: number,
  o: {
    line?: boolean;
    bars?: boolean;
    anchorMs?: number;
    text?: string;
    widthPx?: number;
    minMs?: number;
    scrapeMs?: number;
  } = {},
) =>
  planRangeView({
    tenant: 'demo',
    scope: 'A',
    text: o.text ?? 'up',
    vars: '[]',
    rate: true,
    line: o.line ?? true,
    ...(o.bars === undefined ? {} : { bars: o.bars }),
    ...(o.minMs === undefined ? {} : { minMs: o.minMs }),
    ...(o.scrapeMs === undefined ? {} : { scrapeMs: o.scrapeMs }),
    window: { fromMs, toMs },
    widthPx: o.widthPx ?? 1200,
    epoch: 0,
    anchorMs: o.anchorMs ?? 1_000 * B,
  });

describe('rangeView (#304 §4.1, §A.7)', () => {
  it('chunkable and usesRangeMacro', () => {
    expect(chunkable('up')).toBe(true);
    expect(chunkable('rate(x[5m] @ start())')).toBe(false);
    expect(chunkable('x @ end( )')).toBe(false);
    expect(chunkable('x @ 1700000000')).toBe(true);
    expect(usesRangeMacro('increase(x[$__range])')).toBe(true);
    expect(usesRangeMacro('x / ${__range_s}')).toBe(true);
    expect(usesRangeMacro('x * $__range_ms')).toBe(true);
    expect(usesRangeMacro('rate(x[$__rate_interval])')).toBe(false);
  });

  it('plans the grid, buckets and flanks', () => {
    const v = plan(10 * B, 10 * B + H);
    expect(v?.grid).toEqual({ startMs: 10 * B, endMs: 10 * B + H, stepMs: 15_000 });
    expect(v?.visible).toEqual({ k0: 10, k1: 11 });
    expect(v?.flanks).toEqual([
      { k0: 9, k1: 10 },
      { k0: 11, k1: 12 },
    ]);
    expect(v?.windowMs).toBe(H);
    expect(v?.id.rangeMs).toBeNull();
    expect(v?.idKey).toBe(identityKey(v?.id ?? (null as never)));
    expect(plan(10 * B, 10 * B + H, { line: false })?.flanks).toEqual([]);
    // Left clamped at bucket 0; right dropped past the anchor's bucket.
    expect(plan(0, H)?.flanks).toEqual([{ k0: 1, k1: 2 }]);
    expect(plan(10 * B, 10 * B + H, { anchorMs: 10 * B + H })?.flanks).toEqual([{ k0: 9, k1: 10 }]);
    expect(plan(10 * B, 10 * B + H, { text: 'increase(x[$__range])' })?.id.rangeMs).toBe(H);
  });

  // 600 CSS px: 1 200 points (two per px).
  it('ladder levels', () => {
    const at = (span: number) => plan(100 * B, 100 * B + span, { widthPx: 600 });
    const steps = (span: number) => {
      const v = at(span);
      return v === null ? null : ladderOf(v, 600).map((l) => [l.factor, l.stepMs]);
    };
    expect(at(H)?.id.stepMs).toBe(15_000);
    expect(steps(H)).toEqual([[9, 30_000]]);
    expect(at(6 * H)?.id.stepMs).toBe(15_000);
    expect(steps(6 * H)).toEqual([
      [3, 60_000],
      [9, 120_000],
    ]);
    expect(at(24 * H)?.id.stepMs).toBe(60_000);
    expect(steps(24 * H)).toEqual([
      [3, 300_000],
      [9, 600_000],
    ]);
    const v = at(6 * H);
    const three = v === null ? undefined : ladderOf(v, 600)[0];
    // 18 h about the centre at 60 s: buckets of 256 min.
    const c = 100 * B + 3 * H;
    const k = 256 * 60_000;
    expect(three?.run).toEqual({
      k0: Math.floor((c - 9 * H) / k),
      k1: Math.floor((c + 9 * H) / k) + 1,
    });
  });

  it('ladder ends at now', () => {
    // A window ending at the anchor: the 3× level ends there too, its extra width in the past.
    const end = 100 * B + 6 * H;
    const v = plan(100 * B, end, { anchorMs: end, widthPx: 600 });
    const three = v === null ? undefined : ladderOf(v, 600)[0];
    const k = 256 * 60_000;
    expect(three?.run).toEqual({
      k0: Math.floor((end - 18 * H) / k),
      k1: Math.floor(end / k) + 1,
    });
  });

  it('coarse step', () => {
    const one = plan(100 * B, 100 * B + H, { widthPx: 600 });
    const six = plan(100 * B, 100 * B + 6 * H, { widthPx: 600 });
    expect(one === null ? undefined : coarseStep(one, 600)).toBeNull();
    expect(six === null ? undefined : coarseStep(six, 600)).toBe(60_000);
  });

  it('two points per px: 6 h at 400 px', () => {
    const v = plan(100 * B, 100 * B + 6 * H, { widthPx: 400 });
    expect(v?.id.stepMs).toBe(30_000);
    expect(v?.grid.stepMs).toBe(30_000);
    // The CSS width is still what is sent as width_px.
    expect(v?.widthPx).toBe(400);
    // The coarse pass at a quarter of the sample width: 6 h over 200 points.
    expect(v === null ? undefined : coarseStep(v, 400)).toBe(120_000);
    expect(v === null ? undefined : ladderOf(v, 400).map((l) => [l.factor, l.stepMs])).toEqual([
      [3, 60_000],
      [9, 300_000],
    ]);
  });

  // #849: one step for the view, its flanks and what is fetched ahead for a zoom.
  it('bars: a step per 4 px of plot, on the ladder too, and no coarse pass', () => {
    const v = plan(100 * B, 100 * B + 24 * H, { bars: true, widthPx: 500 });
    if (v === null) throw new Error('no view');
    expect(v.id.stepMs).toBe(900_000);
    expect(ladderOf(v, 500).map((l) => [l.factor, l.stepMs])).toEqual([
      [3, 3_600_000],
      [9, 10_800_000],
    ]);
    expect(coarseStep(v, 500)).toBeNull();
    expect(plan(100 * B, 100 * B + 24 * H, { widthPx: 500 })?.id.stepMs).toBe(60_000);
  });
});

describe('a minimum step (ADR-0092)', () => {
  const M5 = 300_000;
  it('bounds the view, its ladder and its coarse pass', () => {
    const plain = plan(100 * B, 100 * B + H, { widthPx: 600 });
    const v = plan(100 * B, 100 * B + H, { widthPx: 600, minMs: M5 });
    if (v === null || plain === null) throw new Error('no view');
    expect(v.id.stepMs).toBe(M5);
    // No coarse pass: it would be no coarser than the view.
    expect(coarseStep(v, 600)).toBeNull();
    // The levels of 3 h and 9 h would be finer than the minimum.
    expect(ladderOf(v, 600)).toEqual([]);
    for (const span of [H, 24 * H, 24 * 7 * H]) {
      const w = plan(1000 * B, 1000 * B + span, { widthPx: 600, minMs: M5, anchorMs: 10_000 * B });
      if (w === null) throw new Error('no view');
      for (const l of ladderOf(w, 600)) expect(l.stepMs).toBeGreaterThan(w.id.stepMs);
      const c = coarseStep(w, 600);
      if (c !== null) expect(c).toBeGreaterThan(w.id.stepMs);
    }
  });

  it('a view without the settings is what it was, member for member', () => {
    const v = plan(10 * B, 10 * B + H);
    expect(Object.keys(v ?? {})).not.toContain('minMs');
    expect(Object.keys(v?.id ?? {})).not.toContain('scrapeMs');
    expect(v?.idKey).toBe('["demo","A","up","[]",true,null,15000]');
    expect(plan(10 * B, 10 * B + H, { minMs: 0 })).toEqual(v);
  });
});
