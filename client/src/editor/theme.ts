/**
 * The editor's theme and highlight style (plan #63 Part B, B.2; T09 §4.8): only design tokens
 * (`var(--…)`, `ci:token-lint`). The theme is a constructed stylesheet adopted by the editor's
 * shadow root (ADR-0014 §9); custom properties inherit into it, so it follows `data-theme`.
 */
import { HighlightStyle } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';

/** The line under what has just changed. */
export const LIT_LINE = 'inset 0 calc(-1 * var(--size-focus-ring)) 0 var(--accent)';

export const promqlHighlight = HighlightStyle.define([
  {
    tag: [tags.keyword, tags.operatorKeyword, tags.modifier, tags.logicOperator],
    color: 'var(--syn-keyword)',
  },
  { tag: tags.function(tags.variableName), color: 'var(--syn-func)' },
  { tag: tags.string, color: 'var(--syn-string)' },
  { tag: tags.number, color: 'var(--syn-number)' },
  { tag: tags.labelName, color: 'var(--syn-label)' },
  // A host that has a colour for metrics gives it (VL-030).
  { tag: tags.variableName, color: 'var(--syn-metric, var(--text))' },
  {
    tag: [
      tags.operator,
      tags.arithmeticOperator,
      tags.paren,
      tags.squareBracket,
      tags.brace,
      tags.comment,
    ],
    color: 'var(--text-muted)',
  },
  // No client-side error colour: only PulsusDB decides validity (T09-002).
  { tag: tags.invalid, color: 'var(--text)' },
]);

export const promqlTheme = EditorView.theme({
  '&': {
    color: 'var(--text)',
    backgroundColor: 'transparent',
    fontSize: 'var(--query-editor-font-size, var(--font-size-md))',
  },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: 'var(--line-height-normal)',
    // Twelve lines, then it scrolls (T09-004); a host may set `--query-editor-max-height` (custom
    // properties inherit into the shadow root): the panel editor's host scrolls itself (`none`).
    maxHeight:
      'var(--query-editor-max-height, calc(var(--font-size-md) * var(--line-height-normal) * 12 + 2 * var(--space-2)))',
    overflow: 'auto',
  },
  '.cm-content': { padding: 'var(--space-2) 0', caretColor: 'var(--text)' },
  '.cm-line': { padding: '0 var(--space-3)' },
  // The page draws the focus ring on the host with :focus-within.
  '&.cm-focused': { outline: 'none' },
  '.cm-blank': { color: 'var(--text-muted)' },
  '.cm-window, .cm-window span': { color: 'var(--text-muted) !important' },
  '.cm-placeholder': { color: 'var(--text-muted)' },
  // Accent, not a state colour: a query error is not an entity state (VL-003).
  '.cm-lintRange-error': {
    backgroundImage: 'none',
    textDecoration: 'underline wavy var(--accent)',
    textUnderlineOffset: 'var(--space-1)',
  },
  // What a click has just changed (T09 §4.10).
  // The words keep their contrast on the wash, which lies on the lightest ground; the line makes it seen.
  '.cm-lit': {
    background: 'linear-gradient(var(--accent-wash), var(--accent-wash)), var(--surface-1)',
    boxShadow: LIT_LINE,
  },
  '.cm-tooltip': {
    background: 'var(--surface-2)',
    color: 'var(--text)',
    border: 'var(--border-hairline) solid var(--hairline)',
    borderRadius: 'var(--radius)',
  },
  // In the top layer (`topLayer.ts`): without the box that a browser gives a popover.
  '.cm-tooltip[popover]': {
    right: 'auto',
    bottom: 'auto',
    margin: '0',
    padding: '0',
    overflow: 'visible',
  },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    background: 'var(--surface-hover)',
    color: 'var(--text)',
  },
  '.cm-completionDetail': { color: 'var(--text-muted)', marginLeft: 'var(--space-2)' },
  '.cm-matchingBracket': { background: 'var(--query-editor-bracket, var(--brush))' },
});
