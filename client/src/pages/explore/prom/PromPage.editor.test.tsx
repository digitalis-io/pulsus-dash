// unit:prom-several with the real editor (SRF-030, T09-006): Ctrl+Z in the field goes through the changes of the query in
// hand, never into the text of another one.
import '../../../test/editorDom';
import { undo as undoKey } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { later } from '../../../test/promPageKit';
import { button, inHand, more, other, page, settled, undo } from '../../../test/promSeveralKit';

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
});

const A = 'sum(a_total)';
const B = 'max(b_bytes)';

const view = (): Promise<EditorView> =>
  waitFor(() => {
    for (const el of document.querySelectorAll('[data-editor-host] > div')) {
      const cm = el.shadowRoot?.querySelector<HTMLElement>('.cm-editor');
      const v = cm == null ? null : EditorView.findFromDOM(cm);
      if (v !== null) return v;
    }
    throw new Error('no editor yet');
  });
const text = (v: EditorView) => v.state.doc.toString();
const type = (v: EditorView, insert: string) => {
  act(() => {
    v.dispatch({
      changes: { from: v.state.doc.length, insert },
      userEvent: 'input.type',
    });
  });
};
const ctrlZ = (v: EditorView): boolean => {
  let did = false;
  act(() => {
    did = undoKey(v);
  });
  return did;
};

describe('unit:prom-several Ctrl+Z in the field', () => {
  it('after another query is taken in hand it has nothing of the one before', async () => {
    const p = await page(A, more(B));
    await settled(4);
    const v = await view();
    fireEvent.click(await other('B'));
    expect([inHand(), text(v)]).toEqual(['B', B]);
    expect(ctrlZ(v)).toBe(false);
    expect(text(v)).toBe(B);
    fireEvent.click(await other('A'));
    await later(30);
    expect(p.all()).toEqual([A, B]);
  });

  it('each query keeps its own changes', async () => {
    const p = await page(A, more(B));
    await settled(4);
    const v = await view();
    type(v, ' + 1');
    fireEvent.click(await other('B'));
    await waitFor(() => {
      expect(p.all()).toEqual([`${A} + 1`, B]);
    });
    type(v, ' + 2');
    fireEvent.click(await other('A'));
    await waitFor(() => {
      expect(p.all()).toEqual([`${A} + 1`, `${B} + 2`]);
    });
    expect(text(v)).toBe(`${A} + 1`);
    ctrlZ(v);
    expect(text(v)).toBe(A);
    expect(ctrlZ(v)).toBe(false);
    fireEvent.click(await other('B'));
    ctrlZ(v);
    expect(text(v)).toBe(B);
  });

  it('nor after one was added, copied, taken out or brought back', async () => {
    const p = await page(A, more(B));
    await settled(4);
    const v = await view();
    fireEvent.click(button('Take query A out'));
    await waitFor(() => {
      expect(text(v)).toBe(B);
    });
    expect(ctrlZ(v)).toBe(false);
    undo();
    await waitFor(() => {
      expect([p.all().length, inHand(), text(v)]).toEqual([2, 'A', A]);
    });
    expect(ctrlZ(v)).toBe(false);
    type(v, ' + 1');
    fireEvent.click(button('Copy query A as another one'));
    await waitFor(() => {
      expect([inHand(), text(v)]).toEqual(['C', `${A} + 1`]);
    });
    expect(ctrlZ(v)).toBe(false);
    fireEvent.click(button('Add query'));
    await waitFor(() => {
      expect([inHand(), text(v)]).toEqual(['D', '']);
    });
    expect(ctrlZ(v)).toBe(false);
    // Back to where another one was in hand.
    await act(() => p.router.navigate(-1));
    await waitFor(() => {
      expect(inHand()).toBe('C');
    });
    ctrlZ(v);
    expect(text(v)).toBe(`${A} + 1`);
  });
});
