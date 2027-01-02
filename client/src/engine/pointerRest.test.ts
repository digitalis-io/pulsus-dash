/** `unit:pointer-rest`: where the mouse rests, for a chart that is drawn under it; over a reload, and when it has left. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pointer } from '../test/engineHarness';
import { followPointer, pointerOn } from './pointerRest';

let end = (): void => undefined;
let top: Element | null = null;
const canvas = document.createElement('canvas');
const cover = document.createElement('div');
cover.dataset['chartPending'] = '';
const inCover = document.createElement('p');
cover.append(inCover);
const frame = document.createElement('div');
frame.append(canvas, cover);
const other = document.createElement('dialog');

beforeEach(() => {
  sessionStorage.clear();
  document.body.append(frame, other);
  document.elementFromPoint = () => top;
  canvas.getBoundingClientRect = () => new DOMRect(100, 50, 600, 200);
  top = canvas;
});
afterEach(() => {
  end();
  document.body.replaceChildren();
  delete (document as Partial<Document>).elementFromPoint;
});
const start = (isReload = false): void => {
  end();
  end = followPointer(isReload);
};

describe('unit:pointer-rest', () => {
  it('is where the mouse was last, on the canvas or on the cover of its chart', () => {
    start();
    expect(pointerOn(canvas)).toBeNull();
    pointer(cover, 'pointermove', 400, 150);
    for (const t of [canvas, cover, inCover]) {
      top = t;
      expect(pointerOn(canvas)).toEqual({ x: 300, y: 100 });
    }
  });

  it('is not where something else lies over it, another chart’s cover included, nor for a finger', () => {
    start();
    pointer(canvas, 'pointermove', 400, 150);
    const far = document.createElement('div');
    far.append(cover.cloneNode());
    for (const t of [other, frame, null, far.firstElementChild]) {
      top = t;
      expect(pointerOn(canvas)).toBeNull();
    }
    top = canvas;
    pointer(canvas, 'pointermove', 400, 150, { pointerType: 'touch' });
    expect(pointerOn(canvas)).toBeNull();
  });

  it('is gone as the mouse leaves the window', () => {
    start();
    pointer(canvas, 'pointermove', 400, 150);
    pointer(canvas, 'pointerout', -1, 150);
    expect(pointerOn(canvas)).toBeNull();
  });

  it('comes along over a reload, once, and not to another page', () => {
    const leave = (): void => {
      start();
      pointer(canvas, 'pointermove', 400, 150);
      dispatchEvent(new Event('pagehide'));
    };
    leave();
    start(true);
    expect(pointerOn(canvas)).toEqual({ x: 300, y: 100 });
    start(true);
    expect(pointerOn(canvas)).toBeNull();
    leave();
    start(false);
    expect(pointerOn(canvas)).toBeNull();
    start(true);
    expect(pointerOn(canvas)).toBeNull();
  });

  it('does without a storage, or with what is broken in it', () => {
    sessionStorage.setItem('pulsus-dash.pointer', '{"x":"1"');
    start(true);
    expect(pointerOn(canvas)).toBeNull();
    end();
    const blocked = vi.fn(() => {
      throw new Error('blocked');
    });
    end = followPointer(true, blocked);
    pointer(canvas, 'pointermove', 400, 150);
    dispatchEvent(new Event('pagehide'));
    expect(pointerOn(canvas)).toEqual({ x: 300, y: 100 });
  });
});
