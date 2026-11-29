/** A panel's queries A–D (board spec v11, #204). Stub: implemented with the change. */
import type { DataPanelSpec, PanelQuery } from '../api/types';
import type { PanelPatch } from './editorState';

export const QUERY_REFS = ['A', 'B', 'C', 'D'] as const;
export type QueryRef = (typeof QUERY_REFS)[number];
export const MAX_PANEL_QUERIES = 0;

export interface RefQuery {
  readonly ref: QueryRef;
  readonly lang: 'promql' | 'logql' | 'expression';
  readonly text: string;
  readonly legendFormat?: string;
}

export type RunTexts = Readonly<Partial<Record<QueryRef, string>>>;

export type Expansion =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly reason: 'unknown' | 'expression' | 'none';
      readonly ref?: QueryRef;
    };

export function panelQueries(_p: DataPanelSpec): readonly RefQuery[] {
  return [];
}

export function primaryQuery(p: DataPanelSpec): PanelQuery {
  return p.query;
}

export function savedRunTexts(_p: DataPanelSpec): RunTexts {
  return {};
}

export function nextRef(_list: readonly RefQuery[]): QueryRef | null {
  return null;
}

export function withQueries(_p: DataPanelSpec, _list: readonly RefQuery[]): PanelPatch {
  return {};
}

export function expandExpression(expr: string, _refs: readonly RefQuery[]): Expansion {
  return { ok: true, text: expr };
}
