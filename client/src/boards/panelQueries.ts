/**
 * A panel's queries A–D (board spec v15, the multi-query version, #204; SRF-030, T07 §4.14 v1).
 * A data panel has one `query` (ref A) or 2 to 4 `queries`, each a ref with its language, text and
 * optional legend name; an expression names the panel's other refs (`A / B`) and runs in the
 * panel's data language. The client expands an expression into one query text (§4.14 v1): each
 * reference becomes `"(" + text + "\n)"`, the newline ending any `#` comment of the operand, so
 * `A / B` beside A and B is three physical queries. The BFF parses none of it (ADR-0015).
 */
import type { DataPanelSpec, PanelQuery, PanelQueryRef, QueryLang } from '../api/types';
import type { PanelPatch } from './editorState';

/** The refs, in the order a new one takes the first free (the Go `queryRefs`). */
export const QUERY_REFS = ['A', 'B', 'C', 'D'] as const;
export type QueryRef = (typeof QUERY_REFS)[number];
/** At most this many refs on a panel (the Go `maxPanelQueries`); two or more are `queries`. */
export const MAX_PANEL_QUERIES = 4;

export type RefQuery = PanelQueryRef;

/** The text each ref runs (the saved text, or the editor's run text, §4.4), by ref. */
export type RunTexts = Readonly<Partial<Record<QueryRef, string>>>;

export type Expansion =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      /** `unknown`: no such ref; `expression`: the ref is an expression (no chaining, v1); `none`: no ref. */
      readonly reason: 'unknown' | 'expression' | 'none';
      readonly ref?: QueryRef;
    };

/** A query's own settings: those it has. */
const settingsOf = (q: PanelQuery | RefQuery): Pick<PanelQuery, 'rankBy' | 'dataInterval'> => ({
  ...(q.rankBy === undefined ? {} : { rankBy: q.rankBy }),
  ...(q.dataInterval === undefined ? {} : { dataInterval: q.dataInterval }),
});

/** The panel's refs in display order: a one-query panel is ref A. */
export function panelQueries(p: DataPanelSpec): readonly RefQuery[] {
  if (p.queries !== undefined) return p.queries;
  const q = p.query ?? { lang: 'promql', text: '' };
  return [
    {
      ref: 'A',
      lang: q.lang,
      text: q.text,
      ...settingsOf(q),
    },
  ];
}

/**
 * Everything of the panel that can name a variable: each ref's text and data interval, then the
 * minimum step (ADR-0092).
 */
export const panelTexts = (p: DataPanelSpec): string[] => [
  ...panelQueries(p).flatMap((q) => [q.text, q.dataInterval ?? '']),
  p.minStep ?? '',
];

/**
 * The panel's first data query (not an expression): what Explore opens, Copy query copies and the
 * log panel runs. Its language is the panel's.
 */
export function primaryQuery(p: DataPanelSpec): PanelQuery {
  if (p.query !== undefined) return p.query;
  for (const q of p.queries ?? []) {
    if (q.lang !== 'expression') {
      return {
        lang: q.lang,
        text: q.text,
        ...settingsOf(q),
      };
    }
  }
  return { lang: 'promql', text: '' };
}

/** Whether the panel has more than one ref. */
export function isMultiQuery(p: DataPanelSpec): boolean {
  return (p.queries?.length ?? 0) > 1;
}

/** The saved text of every ref. */
export function savedRunTexts(p: DataPanelSpec): RunTexts {
  return Object.fromEntries(panelQueries(p).map((q) => [q.ref, q.text]));
}

/** The first ref not in `list`, or null at four. */
export function nextRef(list: readonly RefQuery[]): QueryRef | null {
  if (list.length >= MAX_PANEL_QUERIES) return null;
  return QUERY_REFS.find((r) => !list.some((q) => q.ref === r)) ?? null;
}

/**
 * The patch that sets the panel's refs to `list`, in the one canonical form: one data ref is
 * `query` (its legend name moves to the panel's when the panel has none), two or more `queries`.
 * The key not used is `undefined`: the draft drops it.
 */
export function withQueries(p: DataPanelSpec, list: readonly RefQuery[]): PanelPatch {
  const only = list.length === 1 ? list[0] : undefined;
  if (only !== undefined && only.lang !== 'expression') {
    const legend = only.legendFormat;
    return {
      query: {
        lang: only.lang,
        text: only.text,
        ...settingsOf(only),
      },
      queries: undefined,
      ...(legend !== undefined && p.vis.legendFormat === undefined
        ? { vis: { ...p.vis, legendFormat: legend } }
        : {}),
    };
  }
  return { queries: list.map((q) => ({ ...q })), query: undefined };
}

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

/** Whether two run-text sets run the same texts. */
export function sameRunTexts(a: RunTexts, b: RunTexts): boolean {
  return QUERY_REFS.every((r) => a[r] === b[r]);
}
