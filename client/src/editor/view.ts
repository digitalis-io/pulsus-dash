/**
 * The query editor view (plan #63 Part B §3.5, plan #66 Part A §3.10): CodeMirror 6 in the host's
 * shadow root, one language's extensions (`lang/<id>`), the keymap of T09-004, one history for
 * typing and programmatic edits (T09-006), and every completion through the guard (T09-005,
 * T09-015). `createPromQLView` is the PromQL view over `createQueryView`.
 */
import {
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  CompletionContext,
  completionKeymap,
  type CompletionSource,
} from '@codemirror/autocomplete';
import {
  defaultKeymap,
  history,
  historyField,
  historyKeymap,
  isolateHistory,
} from '@codemirror/commands';
import { bracketMatching, forceParsing, syntaxTree } from '@codemirror/language';
import { setDiagnostics } from '@codemirror/lint';
import {
  Compartment,
  EditorState,
  Prec,
  StateEffect,
  StateField,
  Transaction,
  type Extension,
} from '@codemirror/state';
import { Decoration, EditorView, keymap, placeholder, type DecorationSet } from '@codemirror/view';
import { completionGuard } from './completionGuard';
import { inTopLayer } from './topLayer';
import { probedDispatch } from './probe';
import { PROMQL_COMPLETION } from './lang/promql/complete';
import { promqlExtensions } from './lang/promql/extensions';
import type { Diagnostic, PromSource } from './lang/types';
import { LIT_LINE, promqlTheme } from './theme';

export interface PromQLViewOptions {
  readonly parent: HTMLElement;
  readonly root: ShadowRoot;
  readonly doc: string;
  readonly label: string;
  readonly placeholder: string;
  readonly source: PromSource;
  readonly onChange: (text: string) => void;
  readonly onRun: () => void;
  readonly onEscape: () => void;
  /** No edits by the user (default false); `setReadOnly` changes it. */
  readonly readOnly?: boolean;
  /** Enter runs and Shift+Enter breaks the line (default false). */
  readonly enterRuns?: boolean;
  /** Long lines soft-wrap (default false). */
  readonly wrap?: boolean;
}

/** The read-only state of a view (plan #64 review r1: the board is saving or discarding). */
const readOnlyCompartment = new Compartment();

function readOnlyExtension(on: boolean): Extension {
  return [
    EditorState.readOnly.of(on),
    EditorView.contentAttributes.of({ 'aria-readonly': on ? 'true' : 'false' }),
  ];
}

/** Makes the view read-only, or editable again. */
export function setReadOnly(view: EditorView, on: boolean): void {
  if (view.state.readOnly === on) return;
  view.dispatch({ effects: readOnlyCompartment.reconfigure(readOnlyExtension(on)) });
}

/** How long a changed part stays lit (T09 §4.10). */
export const LIT_MS = 1_400;

interface Stretch {
  readonly from: number;
  readonly to: number;
}

const setLit = StateEffect.define<readonly Stretch[]>();
const litMark = Decoration.mark({ class: 'cm-lit' });

/** The parts that a click has just changed. They go when something else is typed. */
const litField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(lit, tr) {
    for (const e of tr.effects) {
      if (e.is(setLit)) {
        return Decoration.set(
          e.value.filter((s) => s.to > s.from).map((s) => litMark.range(s.from, s.to)),
        );
      }
    }
    return tr.docChanged ? Decoration.none : lit;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** A change of the text made outside the editor: what is replaced in `before`, and where that stands after it. */
export interface TextChange {
  readonly before: string;
  readonly splices: readonly (Stretch & { readonly insert: string })[];
  readonly stretches: readonly Stretch[];
}

/**
 * Makes just that change, one step of the undo history, and lights it up for a moment. False, and nothing happens, when
 * the document isn't `before`.
 */
export function changeDocument(view: EditorView, c: TextChange): boolean {
  if (view.state.doc.toString() !== c.before) return false;
  view.dispatch({
    changes: c.splices.map((s) => ({ from: s.from, to: s.to, insert: s.insert })),
    effects: setLit.of(c.stretches),
    userEvent: 'input.set',
    annotations: isolateHistory.of('full'),
  });
  const lit = view.state.field(litField);
  if (lit.size === 0) return true;
  const still =
    document.documentElement.dataset['motion'] === 'reduced' ||
    typeof view.contentDOM.animate !== 'function';
  if (!still) {
    for (const el of view.contentDOM.querySelectorAll('.cm-lit')) {
      el.animate(
        [
          { backgroundColor: 'var(--accent-wash)', boxShadow: LIT_LINE, offset: 0.6 },
          { backgroundColor: 'transparent', boxShadow: 'none' },
        ],
        {
          duration: LIT_MS,
          fill: 'forwards',
        },
      );
    }
  }
  setTimeout(() => {
    // Another change may have its own by now, and the view may be gone.
    if (view.dom.isConnected && view.state.field(litField) === lit) {
      view.dispatch({ effects: setLit.of([]) });
    }
  }, LIT_MS);
  return true;
}

/**
 * The most a completion request waits for the parser to reach the caret. Only a long document
 * (well past 1 KB) is not parsed that far when the request runs.
 */
const PARSE_BUDGET_MS = 100;

/**
 * How a view starts completion: `typingDelayMs` is `autocompletion`'s `activateOnTypingDelay`
 * (one view-wide value); `slots` is how many `autocomplete` language-data entries are sources.
 */
export interface CompletionTiming {
  readonly typingDelayMs: number;
  readonly slots: 1 | 2;
  /**
   * `autocompletion`'s `updateSyncTime` (how long a finished slot waits for a pending one);
   * CodeMirror's 100 ms when absent.
   */
  readonly updateSyncMs?: number;
}

/**
 * Slot `i` of the language's own completion sources: its `autocomplete` language data at the
 * caret. The context is read from the syntax tree, so a tree that stops before the caret is parsed
 * on first, within `PARSE_BUDGET_MS`, and the request reads the state that holds it. Null when the
 * language has no source in that slot.
 */
export function languageCompletionAt(i: number): CompletionSource {
  return (c) => {
    let ctx = c;
    if (c.view !== undefined && syntaxTree(c.state).length < c.pos) {
      if (forceParsing(c.view, c.pos, PARSE_BUDGET_MS) && c.view.state.doc.eq(c.state.doc)) {
        ctx = new CompletionContext(c.view.state, c.pos, c.explicit, c.view);
      }
    }
    const source = ctx.state.languageDataAt<CompletionSource>('autocomplete', ctx.pos)[i];
    return source === undefined ? null : source(ctx);
  };
}

export interface QueryViewOptions {
  readonly parent: HTMLElement;
  readonly root: ShadowRoot;
  readonly doc: string;
  readonly label: string;
  readonly placeholder: string;
  /** The language extensions (highlighting, completion data). */
  readonly language: Extension;
  /** `override` = slots 0 … `slots − 1`, each through the guard. */
  readonly completion: CompletionTiming;
  readonly onChange: (text: string) => void;
  readonly onRun: () => void;
  readonly onEscape: () => void;
  /** No edits by the user (default false); `setReadOnly` changes it (#64). */
  readonly readOnly?: boolean;
  /** Enter runs and Shift+Enter breaks the line (the query pages); else the other way round. */
  readonly enterRuns?: boolean;
  /** Long lines soft-wrap instead of scrolling sideways (the panel editor, 2026-12-01). */
  readonly wrap?: boolean;
}

export function createQueryView(o: QueryViewOptions): EditorView {
  const g = completionGuard();
  const run = () => {
    o.onRun();
    return true;
  };
  const escape = () => {
    o.onEscape();
    return true;
  };
  const override = Array.from({ length: o.completion.slots }, (_, i) =>
    g.source(languageCompletionAt(i)),
  );
  const state = EditorState.create({
    doc: o.doc,
    extensions: [
      historyCompartment.of(history()),
      autocompletion({
        activateOnTypingDelay: o.completion.typingDelayMs,
        ...(o.completion.updateSyncMs === undefined
          ? {}
          : { updateSyncTime: o.completion.updateSyncMs }),
        maxRenderedOptions: 100,
        icons: false,
        defaultKeymap: false,
        override,
      }),
      // The default completion keys with a guarded Enter; above the run keys, so Escape closes
      // the popup first.
      Prec.highest(
        keymap.of(
          completionKeymap.map((b) =>
            b.run === acceptCompletion ? { ...b, run: g.whenFree(acceptCompletion) } : b,
          ),
        ),
      ),
      // Above defaultKeymap's Mod-Enter. Tab accepts only with the popup open; otherwise it is not
      // handled and focus moves on (T09-004).
      Prec.highest(
        keymap.of([
          // Where Enter runs, Shift+Enter is the new line (the default keys have it).
          { key: o.enterRuns === true ? 'Enter' : 'Shift-Enter', run },
          { key: 'Mod-Enter', run },
          { key: 'Escape', run: escape },
          { key: 'Tab', run: g.whenFree(acceptCompletion) },
        ]),
      ),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap]),
      inTopLayer,
      closeBrackets(),
      bracketMatching(),
      o.language,
      promqlTheme,
      placeholder(o.placeholder),
      EditorView.contentAttributes.of({ 'aria-label': o.label }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) o.onChange(u.state.doc.toString());
      }),
      g.extension,
      litField,
      readOnlyCompartment.of(readOnlyExtension(o.readOnly === true)),
      o.wrap === true ? EditorView.lineWrapping : [],
    ],
  });
  return new EditorView({ parent: o.parent, root: o.root, state, ...probedDispatch() });
}

/** The PromQL view: `createQueryView` with the PromQL extensions and `PROMQL_COMPLETION`. */
export function createPromQLView(o: PromQLViewOptions): EditorView {
  const { source, ...rest } = o;
  return createQueryView({
    ...rest,
    language: promqlExtensions(source),
    completion: PROMQL_COMPLETION,
  });
}

/** Replaces the document (no-op when equal); caret at the end; its own undo event. */
export function setDocument(view: EditorView, text: string): void {
  if (view.state.doc.toString() === text) return;
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    selection: { anchor: text.length },
    userEvent: 'input.set',
    annotations: isolateHistory.of('full'),
  });
}

const historyCompartment = new Compartment();
/** A history with nothing in it. */
const EMPTY_HISTORY = EditorState.create({ extensions: history() }).field(historyField);

/** Which of several texts a field has, by a name of its own, and which there are. */
export interface FieldTurn {
  readonly was: string;
  readonly is: string;
  readonly all: readonly string[];
}

/** The histories of the texts that a view doesn't have just now, each with the text that it leads to. */
const histories = new WeakMap<
  EditorView,
  Map<string, { readonly text: string; readonly history: unknown }>
>();

/**
 * Puts another one of several texts in the field, with its own undo history: Ctrl+Z never leads into the text of another
 * one. The history is empty when it hasn't been here, or has been changed elsewhere since.
 */
export function turnDocument(view: EditorView, text: string, { was, is, all }: FieldTurn): void {
  const kept = histories.get(view) ?? new Map<string, never>();
  histories.set(view, kept);
  kept.set(was, { text: view.state.doc.toString(), history: view.state.field(historyField) });
  for (const name of [...kept.keys()]) if (!all.includes(name)) kept.delete(name);
  const own = kept.get(is);
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    selection: { anchor: text.length },
    annotations: Transaction.addToHistory.of(false),
  });
  const now = own?.text === text ? own.history : EMPTY_HISTORY;
  view.dispatch({
    effects: historyCompartment.reconfigure([history(), historyField.init(() => now)]),
  });
}

/** Replaces the selection with `text`, caret after it; its own undo event. */
export function insertAtSelection(view: EditorView, text: string): void {
  view.dispatch(view.state.replaceSelection(text), {
    userEvent: 'input.complete',
    annotations: isolateHistory.of('full'),
    scrollIntoView: true,
  });
}

/** Shows run diagnostics as errors, clamped to the document; `[]` clears. */
export function showDiagnostics(view: EditorView, d: readonly Diagnostic[]): void {
  const len = view.state.doc.length;
  const clamp = (n: number) => Math.min(Math.max(n, 0), len);
  view.dispatch(
    setDiagnostics(
      view.state,
      d.map((x) => {
        const from = clamp(x.from);
        return { from, to: Math.max(from, clamp(x.to)), severity: 'error', message: x.message };
      }),
    ),
  );
}
