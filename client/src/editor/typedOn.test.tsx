// unit:editor-typed-on (T09 §4.10): what is typed after Run, before the page has the text that ran, stays; on the pages, which
// give the field the text that runs, and in the panel editor, which gives it back every text.
import type { EditorView } from '@codemirror/view';
import { EditorView as View, runScopeHandlers } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState, type JSX } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import '../test/editorDom';
import { FL, fakeLogSource } from '../test/fakeLogSource';
import { F, fakePromSource } from '../test/fakePromSource';
import { key } from '../test/viewIn';
import { QueryFallback } from '../pages/explore/QueryFallback';
import { LogQLEditor } from './LogQLEditor';
import { PromQLEditor } from './PromQLEditor';

afterEach(cleanup);

const EDITORS = { promql: PromQLEditor, logql: LogQLEditor } as const;
const sources = { promql: fakePromSource(F), logql: fakeLogSource(FL) };

/** `page`: the value is the text that ran. `panel`: it is each text at once. */
function Host({ lang, as }: { lang: keyof typeof EDITORS; as: 'page' | 'panel' }): JSX.Element {
  const [ran, setRan] = useState('up');
  const [text, setText] = useState('up');
  const Editor = EDITORS[lang];
  return (
    <>
      <Editor
        value={as === 'page' ? ran : text}
        source={sources[lang] as never}
        diagnostics={[]}
        label="query"
        placeholder=""
        onChange={setText}
        onRun={() => {
          setRan(text);
        }}
        onEscape={() => undefined}
      />
      <button
        type="button"
        onClick={() => {
          setRan('back');
          setText('back');
        }}
      >
        back
      </button>
    </>
  );
}

function viewOf(root: HTMLElement): EditorView {
  const inner = [...(root.querySelector('[data-editor-host]')?.children ?? [])].find(
    (e) => e.shadowRoot !== null,
  );
  const v = View.findFromDOM(inner?.shadowRoot?.querySelector('.cm-editor') as HTMLElement);
  if (v === null) throw new Error('no view');
  return v;
}

const add = (v: EditorView, insert: string) => {
  v.dispatch({ changes: { from: v.state.doc.length, insert }, userEvent: 'input.type' });
};

describe('unit:editor-typed-on', () => {
  for (const lang of ['promql', 'logql'] as const) {
    for (const as of ['page', 'panel'] as const) {
      it(`${lang}, ${as}: letters typed between Run and the render stay`, () => {
        const { container } = render(<Host lang={lang} as={as} />);
        const v = viewOf(container);
        act(() => {
          add(v, 'a');
        });
        act(() => {
          runScopeHandlers(v, key({ key: 'Enter', ctrlKey: true }), 'editor');
          add(v, 'b');
          add(v, 'c');
        });
        expect(v.state.doc.toString()).toBe('upabc');
        // A text from elsewhere takes its place, as ever.
        fireEvent.click(screen.getByRole('button', { name: 'back' }));
        expect(v.state.doc.toString()).toBe('back');
      });
    }
  }

  it('the plain field too', () => {
    function Plain(): JSX.Element {
      const [ran, setRan] = useState('up');
      const [text, setText] = useState('up');
      return (
        <QueryFallback
          value={ran}
          label="query"
          onChange={setText}
          onRun={() => {
            setRan(text);
          }}
        />
      );
    }
    render(<Plain />);
    const field = screen.getByRole('textbox', { name: 'query' });
    fireEvent.change(field, { target: { value: 'upa' } });
    act(() => {
      fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
      fireEvent.change(field, { target: { value: 'upab' } });
    });
    expect(field).toHaveValue('upab');
  });
});
