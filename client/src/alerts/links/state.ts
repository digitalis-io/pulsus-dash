/**
 * A link's state against a board head (#674 §3.3; T16 Table 4.17a, T16-032): the client's twin of
 * the server's `linkstate.Evaluate`, which the stub answers with. The first match wins: a missing
 * board, a deleted board, no panel with the id (top-level or in any section, collapsed or not), a
 * linked ref the panel's closure lacks (a widget has no queries), then the comparison of the panel
 * hash p, the source hash s and the rule hash r: p = s = r in sync; p ≠ s, r = s drifted panel;
 * p = s, r ≠ s drifted rule; else drifted both. The server's `unverified` (a board of a newer
 * spec) has no twin: the client reads only its own schema.
 */
import type { BoardSpec, RuleLinkReason } from '../../api/types';
import { allPanels } from '../../boards/editorState';
import { panelQueries } from '../../boards/panelQueries';
import { isDataPanel } from '../../widgets/spec';
import type { RuleLink } from '../spec';
import { queryHash, type HashQuery } from './hash';

/** A board head as a link reads it. */
export type BoardHead =
  | { readonly status: 'live'; readonly version: number; readonly spec: BoardSpec }
  | { readonly status: 'deleted'; readonly version: number }
  | { readonly status: 'missing' };

export interface LinkEval {
  readonly state: 'inSync' | 'drifted' | 'unlinked';
  readonly drift?: 'panel' | 'rule' | 'both';
  readonly reason?: RuleLinkReason;
  /** The panel side's hash (`sha256:…`): in sync and drifted only. */
  readonly panelHash?: string;
}

/** The queries of panel `id` on `spec` (none for a widget), or null when no panel has the id. */
export function panelQueriesOf(spec: BoardSpec, id: string): HashQuery[] | null {
  const found = allPanels(spec).find((x) => x.panel.id === id);
  if (found === undefined) return null;
  if (!isDataPanel(found.panel)) return [];
  return panelQueries(found.panel).map((q) => ({ ref: q.ref, lang: q.lang, text: q.text }));
}

/** `queryHash` or null when a ref is missing. */
function hashOrNull(qs: readonly HashQuery[], refs: readonly string[]): string | null {
  try {
    return queryHash(qs, refs);
  } catch {
    return null;
  }
}

export function evaluateLink(
  head: BoardHead,
  link: RuleLink,
  ruleQueries: readonly HashQuery[],
): LinkEval {
  if (head.status === 'missing') return { state: 'unlinked', reason: 'boardMissing' };
  if (head.status === 'deleted') return { state: 'unlinked', reason: 'boardDeleted' };
  const pq = panelQueriesOf(head.spec, link.panel);
  if (pq === null) return { state: 'unlinked', reason: 'panelRemoved' };
  const p = hashOrNull(pq, link.refs);
  if (p === null) return { state: 'unlinked', reason: 'refRemoved' };
  const s = link.source.queryHash;
  const r = hashOrNull(ruleQueries, link.refs);
  const panelSame = p === s;
  const ruleSame = r === s;
  if (panelSame && ruleSame) return { state: 'inSync', panelHash: p };
  if (ruleSame) return { state: 'drifted', drift: 'panel', panelHash: p };
  if (panelSame) return { state: 'drifted', drift: 'rule', panelHash: p };
  return { state: 'drifted', drift: 'both', panelHash: p };
}
