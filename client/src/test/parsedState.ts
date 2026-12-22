/**
 * An editor state whose syntax tree is finished (#774). `EditorState.create` parses for at most
 * 20 ms, then keeps the part it has: on a busy host a file's first parse can stop short, and
 * `syntaxTree(state)` ends before the caret. `ensureSyntaxTree` finishes the parse, but a state never
 * changes: only the states made from it hold the finished tree.
 */
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';

export function parsedState(state: EditorState): EditorState {
  ensureSyntaxTree(state, state.doc.length, 1e9);
  const parsed = state.update({}).state;
  if (syntaxTree(parsed).length < state.doc.length) throw new Error('the parse did not finish');
  return parsed;
}
