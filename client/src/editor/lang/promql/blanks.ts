/**
 * How the query page draws two things that nobody has chosen there (T09 §4.9): an empty selector as a grey "…", since a
 * query begun with a function has no metric yet, and a window in grey. The text keeps its `{}`, and where somebody writes it
 * shows as it is: the brackets that the editor closes by itself are one too, with the caret in them.
 */
import type { Extension } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  MatchDecorator,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';

class Blank extends WidgetType {
  override eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = 'cm-blank';
    el.textContent = '…';
    return el;
  }
}

const blank = Decoration.replace({ widget: new Blank() });

/** Whether the caret, or an end of what is selected, touches the place. */
const isWrittenAt = (view: EditorView, from: number, to: number): boolean =>
  view.hasFocus && view.state.selection.ranges.some((r) => r.from <= to && r.to >= from);

// Not in a string or a comment, where brackets are a part of the text.
const QUIET = String.raw`"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|` + '`[^`]*`?|#.*';

const blanks = new MatchDecorator({
  regexp: new RegExp(String.raw`${QUIET}|(\{\})`, 'g'),
  decoration: (m, view, at) => (m[1] === undefined || isWrittenAt(view, at, at + 2) ? null : blank),
});

const windows = new MatchDecorator({
  regexp: new RegExp(String.raw`${QUIET}|(\[[^\]"]*\])`, 'g'),
  decoration: (m) => (m[1] === undefined ? null : Decoration.mark({ class: 'cm-window' })),
});
const drawnWindows: Extension = ViewPlugin.fromClass(
  class {
    drawn: DecorationSet;
    constructor(view: EditorView) {
      this.drawn = windows.createDeco(view);
    }
    update(u: ViewUpdate) {
      this.drawn = windows.updateDeco(u, this.drawn);
    }
  },
  { decorations: (p) => p.drawn },
);

const drawnBlanks: Extension = ViewPlugin.fromClass(
  class {
    drawn: DecorationSet;
    constructor(view: EditorView) {
      this.drawn = blanks.createDeco(view);
    }
    update(u: ViewUpdate) {
      // Where the caret is counts, so all of it anew: a query is short.
      if (u.docChanged || u.selectionSet || u.focusChanged || u.viewportChanged)
        this.drawn = blanks.createDeco(u.view);
    }
  },
  {
    decorations: (p) => p.drawn,
    provide: (p) => EditorView.atomicRanges.of((view) => view.plugin(p)?.drawn ?? Decoration.none),
  },
);

export const quietParts: Extension = [drawnBlanks, drawnWindows];
