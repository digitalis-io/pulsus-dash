// unit:prom-blanks: an empty selector shows as "…" only where nobody writes (T09 §4.9).
import { afterEach, describe, expect, it } from 'vitest';
import { EditorView } from '@codemirror/view';
import { quietParts } from './blanks';

const views: EditorView[] = [];
const open = (doc: string) => {
  const parent = document.createElement('div');
  document.body.append(parent);
  const v = new EditorView({ parent, doc, extensions: [quietParts] });
  views.push(v);
  return v;
};
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});
const blanks = (v: EditorView) => v.dom.querySelectorAll('.cm-blank').length;

describe('unit:prom-blanks', () => {
  it('shows while the caret is elsewhere, and what stands there while somebody writes in it', () => {
    const v = open('rate({}[5m])');
    expect(blanks(v)).toBe(1);
    v.focus();
    v.dispatch({ selection: { anchor: 0 } });
    expect(blanks(v)).toBe(1);
    for (const at of [5, 6, 7]) {
      v.dispatch({ selection: { anchor: at } });
      expect([at, blanks(v)]).toEqual([at, 0]);
    }
    v.dispatch({ selection: { anchor: 9 } });
    expect(blanks(v)).toBe(1);
  });
  it('a bracket just written, with the caret in it, takes the next letter', () => {
    const v = open('up');
    v.focus();
    v.dispatch({ changes: { from: 2, insert: '{}' }, selection: { anchor: 3 } });
    expect(blanks(v)).toBe(0);
    v.dispatch(v.state.replaceSelection('job'));
    expect(v.state.doc.toString()).toBe('up{job}');
  });
  it('not in a string, where it is a part of the value, nor in a comment', () => {
    const v = open('up{a="/{}/", b=\'{}\', c=`{}`} # {}');
    expect(blanks(v)).toBe(0);
  });
});
