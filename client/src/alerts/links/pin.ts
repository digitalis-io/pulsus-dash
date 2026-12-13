/**
 * Pin and detach as link intents (#528 §3.4; ALR-101, T16-031, T16-032 client hash use). Pinning
 * and detaching save the rule with only `spec.links` changed (T16 Table 4.17b); the server's pin
 * route (#579) is used by the pin screens of #627. A pin is checked against the board as it is when it is applied, so a 409 re-applies
 * the intent to the rule as it is now and never resends an old spec.
 */
import type { AlertRulePin, Board, DataPanelSpec } from '../../api/types';
import { allPanels } from '../../boards/editorState';
import { panelQueries } from '../../boards/panelQueries';
import { isDataPanel } from '../../widgets/spec';
import type { AlertRuleSpec, RuleLink } from '../spec';
import { queryHash } from './hash';

export type PinCandidate =
  | {
      readonly ok: true;
      readonly panel: string;
      readonly title: string;
      /** The panel's query hash over the link's refs equals the rule's. */
      readonly same: boolean;
      readonly source: { readonly boardVersion: number; readonly queryHash: string };
    }
  | {
      readonly ok: false;
      readonly panel: string;
      readonly title: string;
      readonly reason: 'otherLanguage' | 'missingRef' | 'alreadyPinned';
    };

export type LinkIntent =
  | { readonly kind: 'pin' | 'detach'; readonly board: string; readonly panel: string }
  | { readonly kind: 'detachAll' };

export type IntentRefusal =
  'done' | 'tooMany' | 'panelGone' | Extract<PinCandidate, { ok: false }>['reason'];

/** At most this many links on a rule (T16 §5.3). */
export const MAX_LINKS = 8;

/** The rule's data language: its first PromQL or LogQL query's. */
function ruleLang(spec: AlertRuleSpec): string | undefined {
  return spec.queries.find((q) => q.lang !== 'expression')?.lang;
}

/** Whether panel `panel` of `board` can carry the rule's link, and the link's source. */
export function pinCandidate(
  spec: AlertRuleSpec,
  board: Board,
  panel: DataPanelSpec,
): PinCandidate {
  const base = { panel: panel.id, title: panel.title };
  if ((spec.links ?? []).some((l) => l.board === board.uid && l.panel === panel.id)) {
    return { ok: false, ...base, reason: 'alreadyPinned' };
  }
  const pq = panelQueries(panel);
  const lang = pq.find((q) => q.lang !== 'expression')?.lang;
  if (lang !== ruleLang(spec)) return { ok: false, ...base, reason: 'otherLanguage' };
  const refs = spec.condition.ref === undefined ? [] : [spec.condition.ref];
  let panelHash: string;
  try {
    panelHash = queryHash(
      pq.map((q) => ({ ref: q.ref, lang: q.lang, text: q.text })),
      refs,
    );
  } catch {
    return { ok: false, ...base, reason: 'missingRef' };
  }
  let ruleHash: string | null;
  try {
    ruleHash = queryHash(spec.queries, refs);
  } catch {
    ruleHash = null;
  }
  return {
    ok: true,
    ...base,
    same: ruleHash === panelHash,
    source: { boardVersion: board.version, queryHash: panelHash },
  };
}

/** The data panel `id` of `board`, if any. */
function panelOf(board: Board, id: string): DataPanelSpec | undefined {
  for (const { panel } of allPanels(board.spec)) {
    if (panel.id === id && isDataPanel(panel)) return panel;
  }
  return undefined;
}

/** `spec` with `links` (the key removed when empty). */
function withLinks(spec: AlertRuleSpec, links: readonly RuleLink[]): AlertRuleSpec {
  const rest: { -readonly [K in keyof AlertRuleSpec]?: AlertRuleSpec[K] } = { ...spec };
  delete rest.links;
  return links.length === 0 ? (rest as AlertRuleSpec) : { ...(rest as AlertRuleSpec), links };
}

/**
 * `spec` with the intent applied to its links only: a pin re-checks the (refetched) board, a
 * detach removes its link, detach all removes the key. `done` when there is nothing to change (the
 * link is there already, or gone); `panelGone` when the chart left the board before the pin.
 */
export function applyIntent(
  spec: AlertRuleSpec,
  i: LinkIntent,
  board: Board | null,
):
  | { readonly ok: true; readonly spec: AlertRuleSpec }
  | { readonly ok: false; readonly reason: IntentRefusal } {
  const links = spec.links ?? [];
  if (i.kind === 'detachAll') {
    return links.length === 0
      ? { ok: false, reason: 'done' }
      : { ok: true, spec: withLinks(spec, []) };
  }
  const has = links.some((l) => l.board === i.board && l.panel === i.panel);
  if (i.kind === 'detach') {
    if (!has) return { ok: false, reason: 'done' };
    return {
      ok: true,
      spec: withLinks(
        spec,
        links.filter((l) => !(l.board === i.board && l.panel === i.panel)),
      ),
    };
  }
  if (has || board === null) return { ok: false, reason: 'done' };
  const panel = panelOf(board, i.panel);
  if (panel === undefined) return { ok: false, reason: 'panelGone' };
  if (links.length >= MAX_LINKS) return { ok: false, reason: 'tooMany' };
  const c = pinCandidate(spec, board, panel);
  if (!c.ok) return { ok: false, reason: c.reason };
  const refs = spec.condition.ref === undefined ? [] : [spec.condition.ref];
  return {
    ok: true,
    spec: withLinks(spec, [
      ...links,
      { board: board.uid, panel: panel.id, refs, origin: false, source: c.source },
    ]),
  };
}

/** Where a pin goes (#627 §3.4): an existing panel of the board, or a new chart on it. */
export type PinTarget =
  | { readonly board: string; readonly panel: string }
  | { readonly board: string; readonly newPanel: true };

/** The pin route's body of a target. */
export function pinBody(_spec: AlertRuleSpec, t: PinTarget): AlertRulePin {
  return { board: t.board };
}

/** Why a new chart cannot carry the rule's link; null when it can. */
export function newPanelRefusal(_spec: AlertRuleSpec): 'newPanelRef' | null {
  return null;
}

export type PinRefusal =
  | 'done'
  | 'otherLanguage'
  | 'missingRef'
  | 'tooMany'
  | 'panelGone'
  | 'boardGone'
  | 'boardFull'
  | 'newPanelRef'
  | 'noBoardAccess';

/** A pin route's refusal; null when `e` is not one. */
export function pinRefusal(_e: unknown): PinRefusal | null {
  return null;
}
