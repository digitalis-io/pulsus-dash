/**
 * A panel's queries A–D (board spec v15, the multi-query version, #204; SRF-030, T07 §4.14 v1).
 * A data panel has one `query` (ref A) or 2 to 4 `queries`, each a ref with its language, text and
 * optional legend name; an expression names the panel's other refs (`A / B`) and runs in the
 * panel's data language (`refRuns.ts`).
 */
import type { DataPanelSpec, PanelQuery, PanelQueryRef } from '../api/types';
import type { PanelPatch } from './editorState';

/** The refs, in the order a new one takes the first free (the Go `queryRefs`). */
export const QUERY_REFS = ['A', 'B', 'C', 'D'] as const;
export type QueryRef = (typeof QUERY_REFS)[number];
/** At most this many refs on a panel (the Go `maxPanelQueries`); two or more are `queries`. */
export const MAX_PANEL_QUERIES = 4;

export type RefQuery = PanelQueryRef;

/** The text each ref runs (the saved text, or the editor's run text, §4.4), by ref. */
export type RunTexts = Readonly<Partial<Record<QueryRef, string>>>;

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

/** Whether two run-text sets run the same texts. */
export function sameRunTexts(a: RunTexts, b: RunTexts): boolean {
  return QUERY_REFS.every((r) => a[r] === b[r]);
}
