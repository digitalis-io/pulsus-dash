/**
 * How the query page draws two things that nobody has chosen there (T09 §4.9): an empty selector as a grey "…", since a
 * query begun with a function has no metric yet (the text keeps its `{}`, and the caret steps over it), and a window in grey.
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

const blanks = new MatchDecorator({
  regexp: /\{\}/g,
  decoration: Decoration.replace({ widget: new Blank() }),
});

const windows = new MatchDecorator({
  // Not in a string, where brackets are a pattern's.
  regexp: /"(?:\\.|[^"\\])*"|(\[[^\]"]*\])/g,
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
      this.drawn = blanks.updateDeco(u, this.drawn);
    }
  },
  {
    decorations: (p) => p.drawn,
    provide: (p) => EditorView.atomicRanges.of((view) => view.plugin(p)?.drawn ?? Decoration.none),
  },
);

export const quietParts: Extension = [drawnBlanks, drawnWindows];
