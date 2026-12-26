/**
 * The state timeline in the Canvas 2D frame (T21-005, T21-009, §4.2; #170): the summary's rows,
 * pages and reductions, the pointer's segment, a click's `select`, and the keyboard moving mark by
 * mark with Enter selecting through the same hit-test.
 */
import { describe, expect, it } from 'vitest';
import type { FrameSummary, StateHoverEvent, StateTimelineSpec } from '../api';
import { FOLLOW_MS } from '../controller/morph';
import { harness, seriesFrame, shownNow } from '../../test/engineHarness';
import { Canvas2DEngine } from './Canvas2DEngine';

const K = '00000000000000a1';
const SPEC: StateTimelineSpec = {
  kind: 'stateTimeline',
  title: 'Health',
  unit: { kind: 'none' },
  mappings: [
    { match: { kind: 'value', value: 0 }, text: 'ok', colour: { role: 'state', state: 'ok' } },
    {
      match: { kind: 'value', value: 1 },
      text: 'failing',
      colour: { role: 'state', state: 'failing' },
    },
  ],
  showValues: 'auto',
  rowHeight: 0.9,
  perPage: 20,
};
const W = { fromMs: 0, toMs: 10_000 };

function show(keyTarget: HTMLElement | null = null) {
  const h = harness(Canvas2DEngine, keyTarget === null ? {} : { keyTarget });
  h.frame.setSpec(SPEC);
  // ok [0,5000), failing [5000,5100) (short), ok [5100,10000).
  h.frame.setData({
    kind: 'series',
    stepMs: 10_000,
    series: [seriesFrame(K, [0, 5000, 5100], [0, 1, 0], { job: 'api' })],
  });
  h.frame.setTimeWindow(W);
  h.frame.resize(600, 200, 1);
  h.flush();
  return h;
}

const last = (a: readonly FrameSummary[]): FrameSummary | undefined => a[a.length - 1];

describe('Canvas2D state timeline', () => {
  it('summarises the rows, the page and the reduction', () => {
    const h = show();
    const s = last(h.a11y);
    expect(s?.kind).toBe('stateTimeline');
    expect(s?.states).toMatchObject({
      total: 1,
      capped: 1,
      page: 0,
      pages: 1,
      rows: 1,
      reduced: 1,
      reducedParts: 1,
    });
    expect(s?.facts?.current).toEqual({ text: 'ok', series: '{job="api"}' });
  });

  it('a click selects the segment through the hit-test', () => {
    const h = show();
    const plot = last(h.a11y)?.plot;
    if (plot === undefined) expect.fail('no plot');
    const x = plot.x + plot.width * 0.25;
    const y = plot.y + 10;
    h.canvas.dispatchEvent(
      new PointerEvent('pointerdown', {
        clientX: x,
        clientY: y,
        button: 0,
        pointerId: 1,
        bubbles: true,
      }),
    );
    h.canvas.dispatchEvent(
      new PointerEvent('pointerup', {
        clientX: x,
        clientY: y,
        button: 0,
        pointerId: 1,
        bubbles: true,
      }),
    );
    h.flush();
    const sel = h.select[h.select.length - 1];
    expect(sel?.item?.kind).toBe('segment');
    if (sel?.item?.kind !== 'segment') return;
    expect(sel.item.displayed).toMatchObject({ fromMs: 0, toMs: 5000, text: 'ok' });
    expect(sel.item.reason).toBe('covers');
  });

  it('the keyboard moves mark by mark; Enter selects the reduction', () => {
    const target = document.createElement('div');
    document.body.append(target);
    const h = show(target);
    const key = (k: string) => {
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }),
      );
      h.flush();
    };
    key('ArrowRight');
    key('ArrowRight');
    const hover = h.hover[h.hover.length - 1] as StateHoverEvent | null;
    expect(hover?.source).toBe('keyboard');
    expect(hover?.item.reason).toBe('reduced');
    expect(hover?.item.displayed.text).toBe('1 state');
    key('Enter');
    const sel = h.select[h.select.length - 1];
    expect(sel?.source).toBe('keyboard');
    expect(sel?.item?.kind === 'segment' && sel.item.atMs).toBe(5000);
    key('Escape');
    expect(h.hover[h.hover.length - 1]).toBeNull();
    target.remove();
  });
});

describe('a mark the keyboard has focused keeps through a refresh (#869)', () => {
  const S = 1_000;
  const at = (n: number): number[] => Array.from({ length: n }, (_, i) => i * S);
  /** ok, then failing from 50 s on; from 63 s ok again. Samples every second. */
  const state = (ts: readonly number[]) => ts.map((x) => (x < 50 * S ? 0 : x < 63 * S ? 1 : 0));
  const data = (ts: readonly number[]) => ({
    kind: 'series' as const,
    stepMs: S,
    series: [seriesFrame(K, ts, state(ts), { job: 'api' })],
  });

  function focusEnd() {
    const target = document.createElement('div');
    document.body.append(target);
    const h = harness(Canvas2DEngine, { keyTarget: target, clockNow: true });
    h.frame.setSpec(SPEC);
    h.frame.setData(data(at(60)));
    h.frame.setTimeWindow({ fromMs: 0, toMs: 60 * S });
    h.frame.resize(600, 200, 1);
    h.flush();
    const key = (k: string) => {
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }),
      );
      h.flush();
    };
    const said = () => {
      const e = h.hover.at(-1) as StateHoverEvent | null | undefined;
      return e == null ? null : [e.item.displayed.text, e.item.displayed.fromMs];
    };
    const refresh = (ts: readonly number[], fromMs: number) => {
      h.frame.setTimeWindow({ fromMs, toMs: fromMs + 60 * S }, 'follow');
      h.frame.setData(data(ts));
      h.flush();
    };
    const glide = () => {
      for (let i = 0; i < 2; i++) {
        h.advance(FOLLOW_MS);
        h.flush();
      }
    };
    const from = () => shownNow(h).fromMs;
    key('End');
    expect(said()).toEqual(['failing', 50 * S]);
    return { h, target, key, said, refresh, glide, from };
  }

  it('the refresh waits, and the announced mark is the same one', () => {
    const c = focusEnd();
    c.refresh(at(80), 20 * S);
    c.glide();
    expect(c.from()).toBe(0);
    expect(c.said()).toEqual(['failing', 50 * S]);
    c.target.remove();
  });

  it.each([
    [
      'Escape',
      (c: ReturnType<typeof focusEnd>) => {
        c.key('Escape');
      },
    ],
    [
      'the focus going elsewhere',
      (c: ReturnType<typeof focusEnd>) => {
        c.target.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        c.h.flush();
      },
    ],
  ])('%s lets it go', (_, leave) => {
    const c = focusEnd();
    c.refresh(at(80), 20 * S);
    leave(c);
    c.glide();
    expect(c.said()).toBeNull();
    expect(c.from()).toBe(20 * S);
    c.target.remove();
  });

  it('a refresh without its row ends the focus and goes on', () => {
    const c = focusEnd();
    c.h.frame.setTimeWindow({ fromMs: 20 * S, toMs: 80 * S }, 'follow');
    const gone = data(at(80));
    c.h.frame.setData({
      ...gone,
      series: [seriesFrame('00000000000000b2', at(80), state(at(80)), { job: 'web' })],
    });
    c.h.flush();
    c.glide();
    expect(c.said()).toBeNull();
    expect(c.from()).toBe(20 * S);
    c.target.remove();
  });

  it('new marks before or after it don’t move the focus', () => {
    const c = focusEnd();
    // The same window: the first ok run is now missing its start, so a mark is added before it.
    c.h.frame.setData(data(at(60).slice(20)));
    c.h.flush();
    c.key('Enter');
    const sel = c.h.select.at(-1);
    expect(sel?.item?.kind === 'segment' && sel.item.displayed.text).toBe('failing');
    c.key('ArrowLeft');
    expect(c.said()).toEqual(['ok', 20 * S]);
    // The one it has goes out of view: nothing is announced in its place.
    c.h.frame.setTimeWindow({ fromMs: 55 * S, toMs: 60 * S });
    c.h.flush();
    expect(c.said()).toBeNull();
    c.target.remove();
  });
});
