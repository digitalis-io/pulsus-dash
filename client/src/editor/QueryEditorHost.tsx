/**
 * The React host of a query editor (plan #63 Part B §3.6, §4.4; plan #66 Part A §3.10): the body
 * of the M-UI1 `PromQLEditor`, shared by the language wrappers (`PromQLEditor`, `LogQLEditor`).
 * React owns an empty outer `<div data-editor-host>`. The mount effect creates an inner host with
 * an open shadow root and the view in it, so style modules are adopted stylesheets that
 * `style-src 'self'` allows (ADR-0014 §9); StrictMode's second run attaches to a new element.
 * Props are read through a ref, so a new callback takes effect at once; `language` and
 * `completion` are read at mount.
 */
import type { Extension } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type JSX, type Ref } from 'react';
import type { Diagnostic } from './lang/types';
import {
  changeDocument,
  createQueryView,
  insertAtSelection,
  setDocument,
  setReadOnly,
  showDiagnostics,
  type CompletionTiming,
  turnDocument,
  type FieldTurn,
  type TextChange,
} from './view';

export interface QueryEditorHandle {
  /** No-op before mount. */
  focus(): void;
  /** Replaces the selection with `text` (no-op before mount). */
  insert(text: string): void;
  /** A change made by a click, lit up for a moment (T09 §4.10); no-op when the text isn't the one it was made for. */
  change(c: TextChange): void;
  /** Puts `text` in place of what was typed, one step of the undo history. `turn`: it is another one of several texts, with its own. */
  reset(text: string, turn?: FieldTurn): void;
}

export interface QueryEditorBaseProps {
  /**
   * When it changes it replaces the document, unless it is the text that was run or changed here last: what was typed
   * since then stays.
   */
  readonly value: string;
  readonly onChange: (text: string) => void;
  /** Shift+Enter, Mod+Enter. */
  readonly onRun: () => void;
  /** Escape with no completion popup open. */
  readonly onEscape: () => void;
  /** Shown on change of identity. */
  readonly diagnostics: readonly Diagnostic[];
  /** Read at mount. */
  readonly label: string;
  /** Read at mount. */
  readonly placeholder: string;
  /** No edits while true (the board is saving or discarding). */
  readonly readOnly?: boolean;
  /** On the outer `<div data-editor-host>`. */
  readonly className?: string;
  /** Read at mount: Enter runs and Shift+Enter breaks the line, as on the query pages. */
  readonly enterRuns?: boolean;
  /** Read at mount: long lines soft-wrap (the panel editor's fields, 2026-12-01). */
  readonly wrap?: boolean;
  readonly ref?: Ref<QueryEditorHandle>;
}

export interface QueryEditorHostProps extends QueryEditorBaseProps {
  /** The language extensions, built at mount (once per view). */
  readonly language: () => Extension;
  readonly completion: CompletionTiming;
}

export function QueryEditorHost({ ref, className, ...p }: QueryEditorHostProps): JSX.Element {
  const outer = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const latest = useRef(p);
  /** The text of the last run, or of a change made here: `value` follows it a moment later. */
  const own = useRef<string | null>(null);
  useLayoutEffect(() => {
    latest.current = p;
  });

  useEffect(() => {
    const el = outer.current;
    if (el === null) return;
    const inner = document.createElement('div');
    // A tab stop that delegates into the shadow root: a focus-containing dialog (the board panel
    // editor, plan #64) walks the light DOM for tabbable elements and would otherwise skip the view.
    inner.tabIndex = 0;
    el.append(inner);
    const root = inner.attachShadow({ mode: 'open', delegatesFocus: true });
    const mount = document.createElement('div');
    root.append(mount);
    const v = createQueryView({
      parent: mount,
      root,
      doc: latest.current.value,
      label: latest.current.label,
      placeholder: latest.current.placeholder,
      language: latest.current.language(),
      completion: latest.current.completion,
      onChange: (text) => {
        latest.current.onChange(text);
      },
      onRun: () => {
        own.current = v.state.doc.toString();
        latest.current.onRun();
      },
      onEscape: () => {
        latest.current.onEscape();
      },
      readOnly: latest.current.readOnly === true,
      enterRuns: latest.current.enterRuns === true,
      wrap: latest.current.wrap === true,
    });
    view.current = v;
    // Focus delegated to the host lands on the view's first focusable element, its scroller
    // (`tabindex="-1"`): move it on to the text.
    const onFocusIn = (e: Event): void => {
      if (e.target === v.scrollDOM) v.focus();
    };
    root.addEventListener('focusin', onFocusIn);
    return () => {
      root.removeEventListener('focusin', onFocusIn);
      view.current = null;
      v.destroy();
      inner.remove();
    };
  }, []);

  // In the commit of the value (#863): a key that comes before a later effect would be taken for
  // an old text of the document, and replaced.
  useLayoutEffect(() => {
    const v = view.current;
    const typedOn = own.current === p.value;
    own.current = null;
    if (v !== null && !typedOn && v.state.doc.toString() !== p.value) setDocument(v, p.value);
  }, [p.value]);

  useEffect(() => {
    const v = view.current;
    if (v !== null) showDiagnostics(v, p.diagnostics);
  }, [p.diagnostics]);

  useEffect(() => {
    const v = view.current;
    if (v !== null) setReadOnly(v, p.readOnly === true);
  }, [p.readOnly]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        view.current?.focus();
      },
      insert: (text) => {
        const v = view.current;
        if (v !== null) insertAtSelection(v, text);
      },
      change: (c) => {
        const v = view.current;
        if (v === null) return;
        changeDocument(v, c);
        own.current = v.state.doc.toString();
      },
      reset: (text, turn) => {
        if (view.current === null) return;
        if (turn === undefined) setDocument(view.current, text);
        else turnDocument(view.current, text, turn);
        own.current = text;
      },
    }),
    [],
  );

  return <div ref={outer} data-editor-host="" className={className} />;
}
