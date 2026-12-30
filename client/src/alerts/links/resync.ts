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
  type FieldError,
  type LinkDrift,
  type PreviewDraft,
  type QueryLang,
  type ResyncExpect,
} from '../../api/types';
import { canonicalJson } from '../../boards/spec';
import { referencedRefs } from '../../boards/refRuns';
import { DEFAULT_INTERVAL_MS, intervalMs, intervalVariable } from '../../boards/stepInterval';
import { EVERY_VALUE } from '../../boards/resolveVariables';
import { usesOf, wideUse } from '../../boards/wideUses';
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

/** The largest data interval of the inputs that the expression `ref` has among `queries` (the server's `inputsInterval`). */
function inputsInterval(queries: readonly RuleQuery[], ref: string): number {
  const of = (name: string, seen: readonly string[], own: boolean): number => {
    const q = queries.find((x) => x.ref === name);
    if (own && q?.scrapeMs !== undefined) return q.scrapeMs;
    if (q?.lang !== 'expression' || seen.includes(name)) return 0;
    return Math.max(0, ...referencedRefs(q.text).map((r) => of(r, [...seen, name], true)));
  };
  return of(ref, [], false);
}

type DriftRef = LinkDrift['refs'][number];

/**
 * Whether the re-sync brings the panel's query of `r` into `spec`, the rule before it: it has none of that ref, or
 * another. Not `r.same`: the drift has no rule side of a query that the rule has outside its part of the link.
 */
export function brought(spec: AlertRuleSpec, r: DriftRef): boolean {
  const q = spec.queries.find((x) => x.ref === r.ref);
  return r.panel !== undefined && (q?.lang !== r.panel.lang || q.text !== r.panel.text);
}

/** The rule's variables on an All that the board no longer sends (the server's `misusesAll`), without the fan-out's. */
function strayAlls(spec: AlertRuleSpec, drift: Pick<LinkDrift, 'boardVars'>) {
  return Object.entries(spec.varAll ?? {}).flatMap(([name, pattern]) => {
    const v = drift.boardVars?.find((x) => x.name === name);
    const sent =
      v?.all === pattern || (v?.typed === true && pattern !== EVERY_VALUE && pattern !== '.*');
    return sent || spec.fanOut?.variable === name ? [] : [{ name, pattern, v }];
  });
}

/** The language whose scanner reads query `q` of `spec`: an expression's is that of the rule's data. */
const langOf = (spec: AlertRuleSpec, q: RuleQuery): QueryLang =>
  (q.lang === 'expression' ? spec.queries.find((x) => x.lang !== 'expression') : q)?.lang ===
  'logql'
    ? 'logql'
    : 'promql';

/**
 * What refuses the re-sync of `spec` to `after`, as the server's `resyncedRule` answers it: an added query whose data
 * interval is a variable that the rule doesn't bind; of the queries that it brings, one that uses a variable of
 * the board that the rule doesn't bind, and one that uses a variable on an All, which the board no longer sends,
 * otherwise than as the whole value of a `=~` matcher: there the rule would watch other series than the panel shows.
 */
export function resyncRefusals(
  spec: AlertRuleSpec,
  after: AlertRuleSpec,
  drift: LinkDrift,
): FieldError[] {
  const at = (ref: string, member: string, key: string): FieldError => ({
    pointer: `/queries/${String(after.queries.findIndex((q) => q.ref === ref))}/${member}`,
    messageKey: `rule.resync.${key}`,
  });
  const refs = drift.refs.filter((r) => brought(spec, r)).map((r) => r.ref);
  const bringsIn = after.queries.filter((q) => refs.some((ref) => ref === q.ref));
  const stray = strayAlls(spec, drift);
  const open = (drift.boardVars ?? []).filter((v) => spec.vars?.[v.name] === undefined);
  return [
    ...after.queries
      .slice(spec.queries.length)
      .filter((q) => intervalOf(spec, drift, q.ref) === 'unbound')
      .map((q) => at(q.ref, 'scrapeMs', 'interval.unbound')),
    ...bringsIn
      .filter(
        (q) =>
          q.lang !== 'expression' && open.some((v) => usesOf(langOf(after, q), q.text, v.name) > 0),
      )
      .map((q) => at(q.ref, 'text', 'var.unbound')),
    ...bringsIn
      .filter((q) => stray.some((v) => !wideUse(langOf(after, q), q.text, v.name)))
      .map((q) => at(q.ref, 'text', 'var.every')),
  ];
}

const intervalOf = (spec: AlertRuleSpec, drift: LinkDrift, ref: string) => {
  const text = drift.refs.find((r) => r.ref === ref)?.panel?.dataInterval;
  return text === undefined ? null : ruleInterval(spec, text);
};

/** What Compare says of a rule after a re-sync, or of one in sync, that is no refusal. */
export type ResyncNote =
  /** The panel can show series that the rule, on `pattern`, doesn't watch. */
  | {
      readonly kind: 'narrower';
      readonly refs: readonly string[];
      readonly variable: string;
      readonly pattern: string;
    }
  /** The queries stay, and use a variable that has changed or gone where the rule then watches other series. */
  | { readonly kind: 'differs'; readonly refs: readonly string[]; readonly variable: string }
  /** The panel's data interval is a variable that the rule doesn't bind: the query keeps its own. */
  | {
      readonly kind: 'keepsInterval';
      readonly refs: readonly string[];
      readonly variable: string;
      readonly ms: number;
    };

/** Whether the pattern matches a series without the label; one that can't be read here may. */
function matchesNone(pattern: string): boolean {
  try {
    return new RegExp(`^(?:${pattern})$`).test('');
  } catch {
    return true;
  }
}

/** The notes on `after`, the rule `spec` once re-synced (or `spec` itself, in sync). */
export function resyncNotes(
  spec: AlertRuleSpec,
  after: AlertRuleSpec,
  drift: LinkDrift,
): ResyncNote[] {
  const isBrought = (ref: string) => drift.refs.some((r) => r.ref === ref && brought(spec, r));
  const linked = (ref: string) => drift.refs.some((r) => r.ref === ref && r.panel !== undefined);
  const out: ResyncNote[] = [];
  for (const { name, pattern, v } of strayAlls(spec, drift)) {
    const refs = { narrower: [] as string[], differs: [] as string[] };
    // `.*` is every series; `.+` all but those without the label; another pattern may leave out any.
    const less =
      v !== undefined &&
      pattern !== '.*' &&
      (pattern !== EVERY_VALUE || (v.all !== undefined && matchesNone(v.all)));
    for (const q of after.queries) {
      const lang = langOf(after, q);
      if (usesOf(lang, q.text, name) === 0) continue;
      if (wideUse(lang, q.text, name)) {
        if (less && linked(q.ref)) refs.narrower.push(q.ref);
      } else if (!isBrought(q.ref) && (linked(q.ref) || v !== undefined)) refs.differs.push(q.ref);
    }
    if (refs.narrower.length > 0)
      out.push({ kind: 'narrower', refs: refs.narrower, variable: name, pattern });
    if (refs.differs.length > 0) out.push({ kind: 'differs', refs: refs.differs, variable: name });
  }
  for (const q of spec.queries) {
    if (!isBrought(q.ref) || intervalOf(spec, drift, q.ref) !== 'unbound') continue;
    const text = drift.refs.find((r) => r.ref === q.ref)?.panel?.dataInterval ?? '';
    const variable = intervalVariable(text) ?? text;
    out.push({
      kind: 'keepsInterval',
      refs: [q.ref],
      variable,
      ms: q.scrapeMs ?? DEFAULT_INTERVAL_MS,
    });
  }
  return out;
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
 * with a panel side overwrites the language and text of the rule's query of that ref (its rate and
 * planStepMs kept); refs the rule lacks are appended in ref order; each has the data interval that the
 * drift names, if it does (ADR-0092). An expression's own is raised to its inputs', outside the link too
 * if they got slower; the link's source becomes the drift's board version and panel hash. Everything else is kept, each query with its own language.
 */
export function resyncedSpec(spec: AlertRuleSpec, drift: LinkDrift): AlertRuleSpec {
  const queries: RuleQuery[] = [...spec.queries];
  const linked = new Set<string>();
  for (const r of drift.refs) {
    if (r.panel === undefined) continue;
    linked.add(r.ref);
    const i = queries.findIndex((q) => q.ref === r.ref);
    const { lang, text, scrapeMs } = r.panel;
    const next = { ref: r.ref, lang, text, ...(scrapeMs === undefined ? {} : { scrapeMs }) };
    if (i < 0) queries.push(next);
    else queries[i] = { ...queries[i], ...next };
  }
  // No expression is over another: a save refuses that.
  queries.forEach((q, i) => {
    if (q.lang !== 'expression' || q.scrapeMs === undefined) return;
    const ms = inputsInterval(queries, q.ref);
    if (ms > q.scrapeMs && (linked.has(q.ref) || ms > inputsInterval(spec.queries, q.ref)))
      queries[i] = { ...q, scrapeMs: ms };
  });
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
