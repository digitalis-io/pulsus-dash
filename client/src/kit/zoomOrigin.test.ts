// unit:zoom-origin (#282): the shared origin a press sets and a surface reads, and the FLIP start.
import { afterEach, describe, expect, it } from 'vitest';
import { withZoom } from '../inspector/host';
import { pRequest } from '../test/inspectorKit';
import {
  lastZoomOrigin,
  noteZoomOrigin,
  originOfPress,
  ORIGIN_TTL_MS,
  zoomRect,
  zoomVars,
} from './zoomOrigin';

function rectOf(el: Element, x: number, y: number, w: number, h: number): void {
  el.getBoundingClientRect = () => new DOMRect(x, y, w, h);
}

afterEach(() => {
  noteZoomOrigin(null);
  document.body.replaceChildren();
});

describe('unit:zoom-origin', () => {
  it('a press notes its origin element: a log row from its text, a chart point, a control', () => {
    const el = (tag: string, id: string, attrs: string[] = []): HTMLElement => {
      const e = document.createElement(tag);
      e.id = id;
      for (const a of attrs) e.setAttribute(a, '');
      return e;
    };
    const rowEl = el('div', 'row', ['data-log-row', 'data-zoom-origin']);
    rowEl.append(el('span', 'msg'));
    const chartEl = el('div', 'chart', ['data-zoom-point']);
    chartEl.append(el('canvas', 'c'), el('button', 'b'));
    document.body.append(rowEl, chartEl);
    const row = document.getElementById('row');
    const msg = document.getElementById('msg');
    msg?.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 5, clientY: 6 }));
    expect(lastZoomOrigin()).toEqual({ el: row, point: null });

    const chart = document.getElementById('chart');
    expect(originOfPress(document.getElementById('c'), 40, 30)).toEqual({
      el: chart,
      point: { x: 40, y: 30, w: 0, h: 0 },
    });
    // A control inside a chart is its own origin; a key press has no point.
    const b = document.getElementById('b');
    expect(originOfPress(b, 1, 1)).toEqual({ el: b, point: null });
    expect(originOfPress(document.getElementById('c'))).toEqual({
      el: document.getElementById('c'),
      point: null,
    });
  });

  it('an origin goes stale after the TTL or when it leaves the document', () => {
    const el = document.createElement('button');
    document.body.append(el);
    noteZoomOrigin({ el, point: null }, 1_000);
    expect(lastZoomOrigin(1_000 + ORIGIN_TTL_MS)).not.toBeNull();
    expect(lastZoomOrigin(1_001 + ORIGIN_TTL_MS)).toBeNull();
    noteZoomOrigin({ el, point: null }, 1_000);
    el.remove();
    expect(lastZoomOrigin(1_000)).toBeNull();
  });

  it('the rect now: the element, the point on it, or null off screen (a plain fade)', () => {
    const el = document.createElement('div');
    document.body.append(el);
    rectOf(el, 10, 20, 300, 18);
    expect(zoomRect({ el, point: null })).toEqual({ x: 10, y: 20, w: 300, h: 18 });
    const p = { x: 50, y: 25, w: 0, h: 0 };
    expect(zoomRect({ el, point: p })).toBe(p);
    expect(zoomRect({ el, point: { x: 900, y: 25, w: 0, h: 0 } })).toBeNull();
    rectOf(el, 10, -40, 300, 18);
    expect(zoomRect({ el, point: null })).toBeNull();
    rectOf(el, 10, 20, 300, 18);
    el.remove();
    expect(zoomRect({ el, point: null })).toBeNull();
    expect(zoomRect(null)).toBeNull();
  });

  it('the FLIP start: centre to centre, the fitting scale, at least 0.04', () => {
    const box = { left: 600, top: 100, w: 400, h: 800 };
    expect(zoomVars(box, { x: 100, y: 491, w: 200, h: 18 })).toEqual({
      '--zoom-x': '-150.00%',
      '--zoom-y': '0.00%',
      '--zoom-scale': '0.040',
      '--zoom-transform-origin': '50% 50%',
    });
    expect(zoomVars(box, { x: 0, y: 0, w: 400, h: 400 })?.['--zoom-scale']).toBe('0.500');
    expect(zoomVars(box, null)).toBeNull();
    expect(zoomVars({ ...box, w: 0 }, { x: 0, y: 0, w: 1, h: 1 })).toBeNull();
  });

  it('an inspect carries the pressed row as its zoom origin; its own origin wins', () => {
    const row = document.createElement('div');
    row.setAttribute('data-zoom-origin', '');
    document.body.append(row);
    row.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(withZoom(pRequest()).zoom).toEqual({ el: row, point: null });
    expect(withZoom(pRequest({ zoom: null })).zoom).toBeNull();
    noteZoomOrigin(null);
    expect(withZoom(pRequest()).zoom).toBeNull();
  });
});
