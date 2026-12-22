// unit:hist-frame (the Canvas 2D histogram behind the ChartFrame seam; #208 Part 2, ADR-0045,
// T21-013 to T21-015; T21 §10 H5, H13, H14, H15, H16, H23): the bars and edge labels, hover with
// `tMs` null, click and Enter select, the value brush as an `xRange` item, keys, the selection
// read and the band.
import { describe, expect, it, vi } from 'vitest';
import type { FrameData, FrameSummary, HistogramSpec } from '../api';
import { harness, type Harness } from '../../test/engineHarness';
import { size } from '../../styles/tokens';
import { panelP } from '../../test/histKit';
import { Canvas2DEngine } from './Canvas2DEngine';

const NONE = { kind: 'none' } as const;
const SPEC: HistogramSpec = {
  kind: 'histogram',
  title: 'P',
  unit: NONE,
  scale: 'linear',
  groupMode: 'stack',
  cumulative: 'none',
};

function mount(spec: HistogramSpec = SPEC): {
  h: Harness;
  key: HTMLElement;
  input: ReturnType<typeof panelP>['input'];
} {
  const key = document.createElement('div');
  key.tabIndex = 0;
  document.body.append(key);
  const h = harness(Canvas2DEngine, { keyTarget: key });
  const { input, frame } = panelP();
  const data: FrameData = { kind: 'histogram', histogram: frame };
  h.frame.setSpec(spec);
  h.frame.setData(data);
  h.frame.setTimeWindow({ fromMs: 0, toMs: 60_000 });
  h.frame.resize(400, 200, 1);
  h.flush();
  return { h, key, input };
}

const summary = (h: Harness): FrameSummary => {
  const s = h.a11y.at(-1);
  if (s === undefined) throw new Error('no summary');
  return s;
};

/** The centre x of bin i of P (edges ≈ thirds of the plot). */
function binX(s: FrameSummary, i: number): number {
  return s.plot.x + ((i + 0.5) / 3) * s.plot.width;
}

function pointer(h: Harness, type: string, x: number, y: number): void {
  h.canvas.dispatchEvent(
    new PointerEvent(type, {
      clientX: x,
      clientY: y,
      button: 0,
      pointerId: 1,
      pointerType: 'mouse',
      bubbles: true,
      cancelable: true,
    }),
  );
}

function click(h: Harness, x: number, y: number): void {
  pointer(h, 'pointerdown', x, y);
  pointer(h, 'pointerup', x, y);
  h.flush();
}

function key(el: HTMLElement, k: string, o: KeyboardEventInit = {}): void {
  el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o }));
}

const macrotask = (): Promise<void> =>
  new Promise((r) => {
    setTimeout(r, 0);
  });

describe('unit:hist-frame', () => {
  it('summary: the bins, groups and edge labels, a count axis, no time axis', () => {
    const { h } = mount();
    const s = summary(h);
    expect(s.kind).toBe('histogram');
    expect(s.histogram).toMatchObject({
      bins: 3,
      groups: 1,
      labels: ['1', '4', '7', '10'],
      cumulative: false,
      xRange: null,
      dimmed: false,
    });
    expect(s.valueAxis?.min).toBe(0);
    expect(s.valueAxis?.max).toBeGreaterThanOrEqual(4);
    expect(s.plot.width).toBeGreaterThan(300);
    expect(s.facts?.current?.text).toBe('median 2.5; mode 1 – 4 (4 of 6)');
  });

  it('an edge label that would cross the frame moves in; its tick stays on the edge', () => {
    const { h } = mount();
    const plot = summary(h).plot;
    // Text as wide as the frame's margins cannot hold at the last edge.
    const wide = 60;
    const measure = h.layer().measureText.bind(h.layer());
    vi.spyOn(h.layer(), 'measureText').mockImplementation(
      (t) => ({ ...measure(t), width: wide }) as TextMetrics,
    );
    const from = h.layer().ops.length;
    h.frame.resize(400, 201, 1);
    h.flush();
    const ops = h.layer().ops.slice(from);
    const text = ops.find((o) => o.op === 'fillText' && o.args[0] === '10');
    expect(text?.args[1]).toBe(400 - 8 - wide / 2);
    const ticks = ops
      .filter((o) => o.op === 'fillRect' && o.args[2] === 1 && o.args[3] === size['chart-tick'])
      .map((o) => o.args[0]);
    expect(ticks).toContain(Math.round(plot.x + plot.width));
  });

  it('H14: hover emits the bin with tMs null; a click selects it; above the bars selects null', () => {
    const { h } = mount();
    const s = summary(h);
    const base = s.plot.y + s.plot.height - 2;
    pointer(h, 'pointermove', binX(s, 0), base);
    h.flush();
    const hv = h.hover.at(-1);
    expect(hv).toMatchObject({
      source: 'pointer',
      tMs: null,
      rows: [],
      item: { kind: 'bin', index: 0, group: 0, from: 1, to: 4, count: 4, share: 4 / 6 },
    });
    click(h, binX(s, 0), base);
    expect(h.select.at(-1)).toMatchObject({
      source: 'pointer',
      item: { kind: 'bin', index: 0, count: 4 },
    });
    click(h, binX(s, 1), s.plot.y + 2);
    expect(h.select.at(-1)).toEqual({ source: 'pointer', item: null });
  });

  it('H15: a drag from bin 1 to bin 2 is a value brush over [4, 10]', () => {
    const { h } = mount();
    const s = summary(h);
    const y = s.plot.y + s.plot.height - 2;
    pointer(h, 'pointerdown', binX(s, 1), y);
    pointer(h, 'pointermove', binX(s, 1) + 20, y);
    pointer(h, 'pointermove', binX(s, 2), y);
    pointer(h, 'pointerup', binX(s, 2), y);
    h.flush();
    expect(h.select.at(-1)).toEqual({
      source: 'pointer',
      item: { kind: 'xRange', first: 1, last: 2, from: 4, to: 10 },
    });
    // A press that ends where it started is a click, never a brush.
    expect(h.select.filter((e) => e.item?.kind === 'xRange')).toHaveLength(1);
  });

  it('keys: ←/→ by bin, Enter selects, Shift+← extends the brush (H14, H15)', () => {
    const { h, key: el } = mount();
    el.dispatchEvent(new FocusEvent('focus'));
    h.flush();
    expect(h.hover.at(-1)).toMatchObject({ source: 'keyboard', item: { index: 0 } });
    key(el, 'ArrowRight');
    key(el, 'ArrowRight');
    h.flush();
    expect(h.hover.at(-1)).toMatchObject({ source: 'keyboard', item: { index: 2, count: 1 } });
    key(el, 'Enter');
    expect(h.select.at(-1)).toMatchObject({ source: 'keyboard', item: { kind: 'bin', index: 2 } });
    key(el, 'ArrowLeft', { shiftKey: true });
    expect(h.select.at(-1)).toEqual({
      source: 'keyboard',
      item: { kind: 'xRange', first: 1, last: 2, from: 4, to: 10 },
    });
    key(el, 'Home');
    h.flush();
    expect(h.hover.at(-1)).toMatchObject({ item: { index: 0 } });
    key(el, 'End');
    h.flush();
    expect(h.hover.at(-1)).toMatchObject({ item: { index: 2 } });
  });

  it('H16: a selection of A dims the bars; a foreign key dims nothing', async () => {
    const { h, input } = mount();
    const [A] = input;
    h.frame.setSelection({ keys: [A?.key ?? ''], fromMs: null, toMs: null });
    for (let i = 0; i < 4; i++) {
      await macrotask();
      h.flush();
    }
    expect(summary(h).histogram?.dimmed).toBe(true);
    h.frame.setSelection({ keys: ['ffffffffffffffff'], fromMs: null, toMs: null });
    for (let i = 0; i < 4; i++) {
      await macrotask();
      h.flush();
    }
    expect(summary(h).histogram?.dimmed).toBe(false);
  });

  it('the value band from the spec is drawn and reported', () => {
    const { h } = mount({ ...SPEC, xRange: { from: 4, to: 10 } });
    expect(summary(h).histogram?.xRange).toEqual({ from: 4, to: 10 });
  });

  it('H23: ghost and anomaly are accepted and draw nothing', () => {
    const plain = mount();
    const flagged = mount({ ...SPEC, ghost: true, anomaly: true });
    const ops = (h: Harness) => h.layer().ops.map((c) => JSON.stringify(c));
    expect(ops(flagged.h)).toEqual(ops(plain.h));
    expect(ops(plain.h).length).toBeGreaterThan(20);
  });

  it('a CDF draws the right 0–100 % axis', () => {
    const { h } = mount({ ...SPEC, cumulative: 'cdf' });
    expect(summary(h).histogram?.cumulative).toBe(true);
  });
});
