/**
 * Pin and detach as link intents (#528 §3.4, #627 §3.4; ALR-101, T16-031, T16-032 client hash use).
 * A pin goes through the server's pin route (#579): `pinBody` is its body, to an existing panel or a
 * new chart, and `pinRefusal` reads its refusals; the server checks the board, adds a new chart and
 * sets the link's state. A detach saves the rule with only `spec.links` changed (T16 Table 4.17b),
 * applied to the rule as it is now, so a 409 never resends an old spec. `pinCandidate` is what the
 * pin dialog says of each chart.
 */
import {
  ForbiddenError,
  isApiError,
  type AlertRulePin,
  type Board,
  type DataPanelSpec,
} from '../../api/types';
import { panelQueries } from '../../boards/panelQueries';
import type { AlertRuleSpec, RuleLink } from '../spec';
import { closure, queryHash, type HashQuery } from './hash';

type RefName = NonNullable<AlertRulePin['refs']>[number];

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
  | { readonly kind: 'pin'; readonly target: PinTarget }
  | { readonly kind: 'detach'; readonly board: string; readonly panel: string }
  | { readonly kind: 'detachAll' };

/** The intents `applyIntent` saves as `links` (a pin goes through the route). */
export type DetachIntent = Exclude<LinkIntent, { readonly kind: 'pin' }>;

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

/** `spec` with `links` (the key removed when empty). */
function withLinks(spec: AlertRuleSpec, links: readonly RuleLink[]): AlertRuleSpec {
  const rest: { -readonly [K in keyof AlertRuleSpec]?: AlertRuleSpec[K] } = { ...spec };
  delete rest.links;
  return links.length === 0 ? (rest as AlertRuleSpec) : { ...(rest as AlertRuleSpec), links };
}

/**
 * `spec` with the detach applied to its links only: a detach removes its link, detach all removes
 * the key. `done` when there is nothing to change (the link, or every link, is gone).
 */
export function applyIntent(
  spec: AlertRuleSpec,
  i: DetachIntent,
):
  | { readonly ok: true; readonly spec: AlertRuleSpec }
  | { readonly ok: false; readonly reason: 'done' } {
  const links = spec.links ?? [];
  if (i.kind === 'detachAll') {
    return links.length === 0
      ? { ok: false, reason: 'done' }
      : { ok: true, spec: withLinks(spec, []) };
  }
  const kept = links.filter((l) => !(l.board === i.board && l.panel === i.panel));
  return kept.length === links.length
    ? { ok: false, reason: 'done' }
    : { ok: true, spec: withLinks(spec, kept) };
}

/** Where a pin goes (#627 §3.4): an existing panel of the board, or a new chart on it. */
export type PinTarget =
  | { readonly board: string; readonly panel: string }
  | { readonly board: string; readonly newPanel: true };

/** The pin route's body of a target: an existing panel with the condition's ref, or a new chart. */
export function pinBody(spec: AlertRuleSpec, t: PinTarget): AlertRulePin {
  if ('newPanel' in t) return { board: t.board, newPanel: true };
  const ref = spec.condition.ref;
  return { board: t.board, panel: t.panel, refs: ref === undefined ? [] : [ref as RefName] };
}

/**
 * Why a new chart cannot carry the rule's link (the server's `rule.pin.newPanel.ref`): the closure
 * of the condition's ref is one query whose ref is not A (a one-query panel reads as ref A, so it
 * could never be in sync); null when it can.
 */
export function newPanelRefusal(spec: AlertRuleSpec): 'newPanelRef' | null {
  const ref = spec.condition.ref;
  if (ref === undefined) return null;
  let shown: HashQuery[];
  try {
    shown = closure(spec.queries, [ref]);
  } catch {
    return null;
  }
  return shown.length === 1 && shown[0]?.ref !== 'A' ? 'newPanelRef' : null;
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

/** The pin route's refusals (#579 §3.6) by message key. */
const REFUSALS: Readonly<Record<string, PinRefusal>> = {
  'rule.pin.duplicate': 'done',
  'rule.pin.lang.mismatch': 'otherLanguage',
  'rule.pin.panel.refMissing': 'missingRef',
  'rule.pin.links.tooMany': 'tooMany',
  'rule.pin.panel.unknown': 'panelGone',
  'rule.pin.panel.notData': 'panelGone',
  'rule.pin.board.unknown': 'boardGone',
  'rule.pin.board.full': 'boardFull',
  'rule.pin.newPanel.ref': 'newPanelRef',
};

/** A pin route's refusal (its first field's, or no board access); null when `e` is not one. */
export function pinRefusal(e: unknown): PinRefusal | null {
  if (e instanceof ForbiddenError) return 'noBoardAccess';
  if (!isApiError(e, 'invalid')) return null;
  const key = e.fields[0]?.messageKey;
  return key === undefined ? null : (REFUSALS[key] ?? null);
}
