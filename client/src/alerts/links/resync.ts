/**
 * Re-sync from the client (#674 §3.3; ALR-096, T16 §5.3): the spec the server saves, the preview
 * drafts of a spec, the paired read of a link's drift and its rule head, and the conditional
 * re-sync.
 *
 * A pair is the drift and a fresh rule head with equal ETags: the dialog never previews a head
 * from the cache (r1 #2). A re-sync sends the pair's ETag and `expect` (the drift's board version
 * and panel hash); the server refuses under its link lock when the board moved (r1 #1). A refusal
 * whose fresh pair would preview the same thing (the same panel hash and the same canonical spec)
 * is sent again with the fresh ETag and `expect`; anything else asks the user to confirm again
 * (r2 #1). A link found in sync is the current head, unchanged (r1 #3).
 */
import type { Api } from '../../api/Api';
import {
  ApiError,
  conflictReason,
  RuleConflictError,
  type AlertRule,
  type LinkDrift,
  type PreviewDraft,
  type ResyncExpect,
} from '../../api/types';
import { canonicalJson } from '../../boards/spec';
import { referencedRefs } from '../../boards/refRuns';
import { DEFAULT_INTERVAL_MS, intervalMs, intervalVariable } from '../../boards/stepInterval';
import { EVERY_VALUE } from '../../boards/resolveVariables';
import { wideUse } from '../../boards/wideUses';
import type { AlertRuleSpec, RuleQuery } from '../spec';

/** The one value that `spec` binds to the variable `name`; undefined: several or All; null: not bound. */
const boundTo = (spec: AlertRuleSpec, name: string): string | undefined | null => {
  const v = spec.vars?.[name];
  return v === undefined ? null : v.length === 1 ? v[0] : undefined;
};

/**
 * A panel query's data interval `text` for a rule (ADR-0092, the server's `panelInterval`): in ms, null at
 * 15 s and where it sets none; `unbound`: a variable that the rule doesn't bind.
 */
export function ruleInterval(spec: AlertRuleSpec, text: string): number | null | 'unbound' {
  const name = intervalVariable(text);
  const value = name === null ? text : boundTo(spec, name);
  if (value === null) return 'unbound';
  const ms = intervalMs(value ?? '');
  return ms === null || ms <= DEFAULT_INTERVAL_MS ? null : ms;
}

/**
 * What a re-sync makes of the interval that the expression `ref` has of its own among the rule's `queries`
 * after it (the server's `raisedInterval`): the largest of its inputs', if that is longer; else undefined.
 */
export function raisedInterval(queries: readonly RuleQuery[], ref: string): number | undefined {
  const of = (name: string, seen: readonly string[], own: boolean): number => {
    const q = queries.find((x) => x.ref === name);
    if (own && q?.scrapeMs !== undefined) return q.scrapeMs;
    if (q?.lang !== 'expression' || seen.includes(name)) return 0;
    return Math.max(0, ...referencedRefs(q.text).map((r) => of(r, [...seen, name], true)));
  };
  const q = queries.find((x) => x.ref === ref);
  if (q?.lang !== 'expression' || q.scrapeMs === undefined) return undefined;
  const ms = of(ref, [], false);
  return ms > q.scrapeMs ? ms : undefined;
}

/** Whether a query that the re-sync adds has a data interval that the rule can't know (refused by the server). */
export function unboundInterval(spec: AlertRuleSpec, drift: LinkDrift): boolean {
  return drift.refs.some(
    (r) =>
      r.panel?.dataInterval !== undefined &&
      !spec.queries.some((q) => q.ref === r.ref) &&
      ruleInterval(spec, r.panel.dataInterval) === 'unbound',
  );
}

/**
 * The queries of `spec`, a re-synced spec, by index, that use a variable it binds to every value of a label where
 * that watches other series than the panel shows (#888 A3f, the server's `misusesEvery`, which refuses it): not as
 * the whole value of a `=~` matcher. Not where the board's All is that pattern itself (`everyVars`): panel and
 * rule send the same. A query that the re-sync leaves only counts for the board's listed ones (`listedVars`).
 */
export function everyValueUnfit(
  spec: AlertRuleSpec,
  drift: Pick<LinkDrift, 'listedVars' | 'everyVars' | 'refs'>,
): number[] {
  const { listedVars = [], everyVars = [] } = drift;
  const names = Object.entries(spec.varAll ?? {}).flatMap(([n, all]) =>
    all === EVERY_VALUE && spec.fanOut?.variable !== n && !everyVars.includes(n) ? [n] : [],
  );
  const data = spec.queries.find((q) => q.lang !== 'expression')?.lang;
  return spec.queries.flatMap((q, i) => {
    const lang = (q.lang === 'expression' ? data : q.lang) === 'logql' ? 'logql' : 'promql';
    const brought = drift.refs.some((r) => r.ref === q.ref && r.panel !== undefined && !r.same);
    return names.every((n) => (!brought && !listedVars.includes(n)) || wideUse(lang, q.text, n))
      ? []
      : [i];
  });
}

export type LinkApi = Pick<Api, 'getAlertRuleLinkDrift' | 'getAlertRule' | 'resyncAlertRuleLink'>;

/** A link's drift and the rule head it was read from (equal ETags). */
export interface LinkPair {
  readonly drift: LinkDrift;
  readonly head: AlertRule;
}

/** Reads of a pair before giving up; conflicts a re-sync retries before throwing. */
export const PAIR_TRIES = 3;
export const RESYNC_RETRIES = 4;

export type ResyncOutcome =
  /** Saved; `changed` false: it was in sync already (re-synced elsewhere). */
  | { readonly kind: 'saved'; readonly rule: AlertRule; readonly changed: boolean }
  /** What was shown no longer holds: the fresh pair, to confirm again. */
  | { readonly kind: 'reconfirm'; readonly pair: LinkPair }
  | { readonly kind: 'unlinked'; readonly pair: LinkPair };

/**
 * The spec the server saves on a re-sync (its steps 2 to 4 without the refusals): each drift ref
 * with a panel side overwrites the language and text of the rule's query of that ref (its rate,
 * planStepMs and scrapeMs kept, but an expression's scrapeMs raised as the drift names it); refs the rule lacks are appended in ref order with the
 * data interval that the drift names (ADR-0092); the link's source becomes the
 * drift's board version and panel hash. Everything else is kept, each query with its own language.
 */
export function resyncedSpec(spec: AlertRuleSpec, drift: LinkDrift): AlertRuleSpec {
  const queries: RuleQuery[] = [...spec.queries];
  for (const r of drift.refs) {
    if (r.panel === undefined) continue;
    const i = queries.findIndex((q) => q.ref === r.ref);
    const q = queries[i];
    if (q === undefined) {
      const { lang, text, scrapeMs } = r.panel;
      queries.push({ ref: r.ref, lang, text, ...(scrapeMs === undefined ? {} : { scrapeMs }) });
    } else {
      const { lang, text, scrapeMs } = r.panel;
      // An expression's own is raised to its inputs' (ADR-0092); a data query keeps its own.
      const raised = lang === 'expression' && scrapeMs !== undefined ? { scrapeMs } : {};
      queries[i] = { ...q, lang, text, ...raised };
    }
  }
  const { board, panel } = drift.link;
  const links = (spec.links ?? []).map((l) =>
    l.board === board &&
    l.panel === panel &&
    drift.boardVersion !== undefined &&
    drift.panelHash !== undefined
      ? { ...l, source: { boardVersion: drift.boardVersion, queryHash: drift.panelHash } }
      : l,
  );
  return { ...spec, queries, ...(spec.links === undefined ? {} : { links }) };
}

/** The preview draft of a spec as it is stored: each query with its own language. */
export function specPreviewDraft(spec: AlertRuleSpec): PreviewDraft {
  return {
    ...(spec.tenant === undefined ? {} : { tenant: spec.tenant }),
    kind: spec.condition.type === 'noData' ? 'absence' : 'threshold',
    queries: spec.queries.map((q) => ({
      ref: q.ref,
      lang: q.lang,
      text: q.text,
      ...(q.rate === undefined ? {} : { rate: q.rate }),
      ...(q.planStepMs === undefined ? {} : { planStepMs: q.planStepMs }),
      ...(q.scrapeMs === undefined ? {} : { scrapeMs: q.scrapeMs }),
    })),
    condition: { ref: spec.condition.ref ?? spec.queries[0]?.ref ?? 'A' },
    interval: spec.interval,
    ...(spec.vars === undefined ? {} : { vars: spec.vars }),
    ...(spec.varAll === undefined ? {} : { varAll: spec.varAll }),
    ...(spec.filters === undefined ? {} : { filters: spec.filters }),
    ...(spec.fanOut === undefined ? {} : { fanOut: spec.fanOut }),
  };
}

/**
 * The drift and the rule head read in parallel (never from the cache); unequal ETags (a write
 * between the two reads) read both again, at most `PAIR_TRIES` times, then `unavailable`.
 */
export async function readLinkPair(
  api: LinkApi,
  uid: string,
  board: string,
  panel: string,
  signal?: AbortSignal,
): Promise<LinkPair> {
  for (let i = 0; i < PAIR_TRIES; i++) {
    const [drift, head] = await Promise.all([
      api.getAlertRuleLinkDrift(uid, board, panel, signal),
      api.getAlertRule(uid, signal),
    ]);
    if (drift.etag === head.etag) return { drift, head };
  }
  throw new ApiError('unavailable', 'the rule kept changing while it was read');
}

/** What a pair previews: the panel side and the whole spec (the head's metadata is outside it). */
function previewKey(p: LinkPair): string {
  return `${p.drift.panelHash ?? ''}\n${canonicalJson(p.head.spec)}`;
}

function expectOf(p: LinkPair): ResyncExpect {
  return { boardVersion: p.drift.boardVersion ?? 0, panelHash: p.drift.panelHash ?? '' };
}

/**
 * Re-syncs the link shown as `shown` (§3.3): at most `RESYNC_RETRIES` + 1 requests. A stale ETag
 * or `panelChanged` reads the pair again: in sync is the current head, saved unchanged; unlinked
 * is `unlinked`; the same preview key is sent again with the fresh ETag and `expect`; else
 * `reconfirm`. `unlinked` reads the pair again too. Anything else, or a fifth conflict, is thrown.
 */
export async function resyncLink(
  api: LinkApi,
  uid: string,
  board: string,
  panel: string,
  shown: LinkPair,
): Promise<ResyncOutcome> {
  const key = previewKey(shown);
  let pair = shown;
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await api.resyncAlertRuleLink(uid, pair.head.etag, board, panel, expectOf(pair));
      return { kind: 'saved', rule: r.rule, changed: r.changed };
    } catch (e) {
      const reason = conflictReason(e);
      if (reason === null && !(e instanceof RuleConflictError)) throw e;
      if (reason !== 'unlinked' && attempt >= RESYNC_RETRIES) throw e;
      const q = await readLinkPair(api, uid, board, panel);
      const state = q.drift.link.state;
      if (state === 'inSync') return { kind: 'saved', rule: q.head, changed: false };
      if (state === 'unlinked') return { kind: 'unlinked', pair: q };
      if (reason === 'unlinked' || state !== 'drifted' || previewKey(q) !== key) {
        return { kind: 'reconfirm', pair: q };
      }
      pair = q;
    }
  }
}
