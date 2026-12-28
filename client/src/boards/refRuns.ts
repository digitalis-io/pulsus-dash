/**
 * What each ref of a panel runs (#204; T07 §4.14 v1): the client expands an expression into one query
 * text, each reference becoming `"(" + text + "\n)"`, the newline ending any `#` comment of the
 * operand, so `A / B` beside A and B is three physical queries. The BFF parses none of it (ADR-0015).
 * Apart from `panelQueries.ts`, which is in the first load.
 */
import type { DataPanelSpec, QueryLang } from '../api/types';
import {
  panelQueries,
  primaryQuery,
  QUERY_REFS,
  type QueryRef,
  type RefQuery,
  type RunTexts,
} from './panelQueries';

export type Expansion =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      /** `unknown`: no such ref; `expression`: the ref is an expression (no chaining, v1); `none`: no ref. */
      readonly reason: 'unknown' | 'expression' | 'none';
      readonly ref?: QueryRef;
    };

/** A character of an identifier, label name or number: a ref token is never next to one. */
const IDENT = /[A-Za-z0-9_:]/;

/**
 * Walks `expr`'s references to refs (T07 §4.14 v1): `A`–`D` as a whole word, outside `"…"`, `'…'`
 * and `` `…` `` strings and `#` line comments. `text` gets every run of `expr` that is not a
 * reference, as it is; `ref` gets each reference and stops the walk by returning false.
 */
function scanRefs(expr: string, text: (s: string) => void, ref: (r: QueryRef) => boolean): void {
  let i = 0;
  while (i < expr.length) {
    const c = expr.charAt(i);
    if (c === '"' || c === "'" || c === '`') {
      // A string, its escapes included (none in a raw string), copied as it is.
      let j = i + 1;
      while (j < expr.length && expr.charAt(j) !== c) {
        j += c !== '`' && expr.charAt(j) === '\\' ? 2 : 1;
      }
      text(expr.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (c === '#') {
      const end = expr.indexOf('\n', i);
      const j = end === -1 ? expr.length : end;
      text(expr.slice(i, j));
      i = j;
      continue;
    }
    const token =
      (QUERY_REFS as readonly string[]).includes(c) &&
      !IDENT.test(expr.charAt(i - 1)) &&
      !IDENT.test(expr.charAt(i + 1));
    if (!token) {
      text(c);
      i++;
      continue;
    }
    if (!ref(c as QueryRef)) return;
    i++;
  }
}

/** The refs `expr` names, in order of first appearance (#543: an expression's sources). */
export function referencedRefs(expr: string): QueryRef[] {
  const out: QueryRef[] = [];
  scanRefs(
    expr,
    () => undefined,
    (r) => {
      if (!out.includes(r)) out.push(r);
      return true;
    },
  );
  return out;
}

/**
 * `expr` with each reference to a ref replaced by `"(" + text + "\n)"` (T07 §4.14 v1). A reference
 * is `A`–`D` as a whole word, outside `"…"`, `'…'` and `` `…` `` strings and `#` line comments.
 * Every ref named must be a data ref of `refs`; an expression with no reference is refused.
 */
export function expandExpression(expr: string, refs: readonly RefQuery[]): Expansion {
  let out = '';
  const state: { refused: Expansion | null; named: boolean } = { refused: null, named: false };
  scanRefs(
    expr,
    (s) => {
      out += s;
    },
    (ref) => {
      const q = refs.find((x) => x.ref === ref);
      if (q === undefined) state.refused = { ok: false, reason: 'unknown', ref };
      else if (q.lang === 'expression') state.refused = { ok: false, reason: 'expression', ref };
      else {
        out += `(${q.text}\n)`;
        state.named = true;
      }
      return state.refused === null;
    },
  );
  if (state.refused !== null) return state.refused;
  return state.named ? { ok: true, text: out } : { ok: false, reason: 'none' };
}

/** One ref as it runs: its language and text (an expression's expansion), or why it cannot run. */
export interface RefRun {
  readonly ref: QueryRef;
  readonly lang: QueryLang;
  /** The run text; '' for an expression that does not expand. */
  readonly text: string;
  readonly legendFormat: string | null;
  /** An expression that does not expand (`expandExpression`'s refusal); null otherwise. */
  readonly refused: Exclude<Expansion, { ok: true }> | null;
}

/** Every ref of `p` with the text it runs: `texts[ref]`, else its saved text; expressions expanded. */
export function refRuns(p: DataPanelSpec, texts: RunTexts): readonly RefRun[] {
  const lang = primaryQuery(p).lang;
  const run = panelQueries(p).map((q) => ({ ...q, text: texts[q.ref] ?? q.text }));
  return run.map((q) => {
    const legendFormat = q.legendFormat ?? null;
    if (q.lang !== 'expression') {
      return { ref: q.ref, lang: q.lang, text: q.text, legendFormat, refused: null };
    }
    // A blank expression is a blank ref (skipped), not a refusal.
    if (q.text.trim() === '') return { ref: q.ref, lang, text: '', legendFormat, refused: null };
    const e = expandExpression(q.text, run);
    return e.ok
      ? { ref: q.ref, lang, text: e.text, legendFormat, refused: null }
      : { ref: q.ref, lang, text: '', legendFormat, refused: e };
  });
}
