import { EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { describe, expect, it } from 'vitest';
import { traceqlExtensions } from './extensions';

/** What each marked word is marked as. */
function marks(doc: string): [string, string][] {
  const state = EditorState.create({ doc, extensions: traceqlExtensions() });
  const out: [string, string][] = [];
  syntaxTree(state).iterate({
    enter: (n) => {
      if (!n.type.isTop) out.push([doc.slice(n.from, n.to), n.name]);
    },
  });
  return out;
}

// unit:traceql-lex (T09-003): what the editor marks.
describe('unit:traceql-lex: highlighting', () => {
  it('attributes, words of the language, functions and values', () => {
    expect(marks('{ span.a = "x" && status = error } | rate() by (.b) | topk(5)')).toEqual(
      expect.arrayContaining([
        ['span.a', 'labelName'],
        ['"x"', 'string'],
        ['status', 'labelName'],
        ['error', 'keyword'],
        ['rate', 'function'],
        ['by', 'keyword'],
        ['topk', 'function'],
        ['5', 'number'],
      ]),
    );
  });

  it('a raw string goes on over lines, one in quotes does not', () => {
    const raw = marks('`a\nb` = 1');
    expect(raw).toContainEqual(['b`', 'string']);
    expect(raw).toContainEqual(['1', 'number']);
    expect(marks('"a\nb = 1')).toContainEqual(['b', 'labelName']);
  });
});
