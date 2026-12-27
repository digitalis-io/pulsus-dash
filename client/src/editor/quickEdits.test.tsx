/**
 * unit:quick-edits (#863): a text typed between a render and the effects of that render stays. The
 * editor used to compare its text with the page's in such an effect, and took the older one of the page
 * for a new one. The stand-in of the page tests did the same as its field appeared: "Add query adds B"
 * then saved B without its text, once in a while. A browser's own input is rendered with its effects in
 * one task (`e2e:quick-edits`), so these tests type outside any event, and outside `act`.
 */
import { EditorView } from '@codemirror/view';
import { render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../test/editorDom';
import { PromQLEditor as StandIn } from '../test/fakeEditor';
import { F, fakePromSource } from '../test/fakePromSource';
import { PromQLEditor, type PromQLEditorProps } from './PromQLEditor';

const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
beforeEach(() => {
  env.IS_REACT_ACT_ENVIRONMENT = false;
});
afterEach(() => {
  env.IS_REACT_ACT_ENVIRONMENT = true;
});

function viewIn(root: ParentNode): EditorView {
  for (const host of root.querySelectorAll('[data-editor-host] > *')) {
    const dom = host.shadowRoot?.querySelector('.cm-editor');
    const view = dom instanceof HTMLElement ? EditorView.findFromDOM(dom) : null;
    if (view !== null) return view;
  }
  throw new Error('no view');
}

/** As the view does on a key: at the end of the document. */
function type(view: EditorView, text: string): void {
  const at = view.state.doc.length;
  view.dispatch({
    changes: { from: at, insert: text },
    selection: { anchor: at + text.length },
    userEvent: 'input.type',
  });
}

/** Sets the stand-in's field and tells React, as the browser does on a key. */
function typeNative(el: HTMLTextAreaElement, text: string): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called on the element below
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  set?.call(el, text);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Tasks and frames enough for every render and effect that is on its way. */
async function idle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
}

/** Runs `then` right after the commit that shows `text`: before the effects of that commit. */
function onceShown(el: HTMLElement, text: string, then: () => void): void {
  const watch = new MutationObserver(() => {
    if (el.textContent !== text) return;
    watch.disconnect();
    then();
  });
  watch.observe(el, { childList: true, characterData: true, subtree: true });
}

const PROPS: Omit<PromQLEditorProps, 'value' | 'onChange'> = {
  source: fakePromSource(F),
  diagnostics: [],
  label: 'Query',
  placeholder: '',
  onRun: vi.fn(),
  onEscape: vi.fn(),
};

describe('unit:quick-edits (the editor)', () => {
  function Page() {
    const [value, setValue] = useState('');
    return (
      <>
        <output>{value}</output>
        <PromQLEditor {...PROPS} value={value} onChange={setValue} />
      </>
    );
  }

  it('a key right after the last one was rendered keeps both', async () => {
    const { container } = render(<Page />);
    await idle();
    const view = viewIn(container);
    onceShown(screen.getByRole('status'), 'a', () => {
      type(view, 'b');
    });
    type(view, 'a');
    await idle();
    expect(view.state.doc.toString()).toBe('ab');
    expect(screen.getByRole('status')).toHaveTextContent('ab');
  });

  it('keys before any render keep all', async () => {
    const { container } = render(<Page />);
    await idle();
    const view = viewIn(container);
    for (const key of 'rate(') type(view, key);
    await idle();
    expect(view.state.doc.toString()).toBe('rate(');
    expect(screen.getByRole('status')).toHaveTextContent('rate(');
  });
});

describe('unit:quick-edits (the stand-in of the page tests)', () => {
  it('a text typed right after the field appears stays', async () => {
    const onChange = vi.fn();
    const host = document.createElement('div');
    document.body.append(host);
    // Typed in the commit that shows the field: before its effects.
    const watch = new MutationObserver(() => {
      const field = host.querySelector('textarea');
      if (field === null) return;
      watch.disconnect();
      typeNative(field, 'up');
    });
    watch.observe(host, { childList: true, subtree: true });
    function Page() {
      const [value, setValue] = useState('');
      return (
        <StandIn
          {...PROPS}
          value={value}
          onChange={(text) => {
            onChange(text);
            setValue(text);
          }}
        />
      );
    }
    function Late() {
      const [on, setOn] = useState(false);
      const show = (): void => {
        setTimeout(() => {
          setOn(true);
        }, 0);
      };
      return on ? <Page /> : <button onClick={show}>Show</button>;
    }
    render(<Late />, { container: host });
    await idle();
    screen.getByRole('button', { name: 'Show' }).click();
    await idle();
    expect(screen.getByRole('textbox')).toHaveValue('up');
    expect(onChange.mock.lastCall).toEqual(['up']);
  });
});
