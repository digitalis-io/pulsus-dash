/**
 * The links of alert messages (#795, T16-027, `docs/server/alert-links.md`). Messages carry addresses
 * without a tenant, and sent messages keep them for good, so the app takes them and replaces each with
 * the page it opens:
 *
 * - `/alerting/rules/<uid>?fp&from&to`: the full link, and the bare rule link without a query;
 * - `/a/<uid>/<fp>/<from>.<to>`: a push's compact link. The server redirects it to the full link; the
 *   app sees it only when the server refused, and then opens the rule page, which says why;
 * - `/alerts/rules`: the link of a test push and of the pipeline's own messages.
 *
 * `alertLinkPage` alone decides which page a link to an alert opens: the alert's own (#792 §4.7), which
 * stays when the run has ended and when the rule is changed or deleted. The messages don't name it, as
 * they are made before it is known: `alertsOfLink` finds it by the fingerprint and the start.
 */
import { eventPath, refOf } from '../alerts/history/address';
import type { Api } from '../api/Api';
import type { AlertEvent, AlertEventQuery, AlertRule, Session } from '../api/types';
import {
  contextSearchString,
  LINK_NOTICE_KEY,
  readContextSearch,
  type SearchEnv,
  type SearchParamPair,
} from '../state/contextSearch';

const MIN = 60_000;
/** A link's range begins this long before its alert (the server's `LensLink` and `pushlink.ForAlert`). */
const LEAD_MS = 60 * MIN;
/** The most pages that are read for the run that fires now: the page that is known waits for them. */
const STILL_PAGES = 10;
/** And the longest that it waits. */
const STILL_MS = 2_500;
/** The largest page of the history. */
const PAGE = 200;

/** What a message's link names: the rule, the alert, and its time range as time expressions, if it has one. */
export interface AlertLink {
  readonly uid: string;
  /** The alert, by its fingerprint and its start; null: the link names none. */
  readonly alert: { readonly fp: string; readonly start: number } | null;
  readonly from: string | null;
  readonly to: string | null;
}

/** Links write instants as epoch milliseconds, the app's addresses as ISO; `now` is the same. */
const EPOCH_MS = /^\d{1,15}$/;
const FINGERPRINT = /^[0-9a-f]{16}$/;
const instant = (v: string | null): string | null =>
  v !== null && EPOCH_MS.test(v) ? new Date(Number(v)).toISOString() : v;

/** The link of `/alerting/rules/<uid>?fp&from&to`. */
export function fullLink(uid: string, search: URLSearchParams): AlertLink {
  const [fp, from] = [search.get('fp') ?? '', search.get('from')];
  const named = FINGERPRINT.test(fp) && from !== null && EPOCH_MS.test(from);
  return {
    uid,
    alert: named ? { fp, start: Number(from) + LEAD_MS } : null,
    from: instant(from),
    to: instant(search.get('to')),
  };
}

/**
 * The link of `/a/<uid>/<fp>/<window>`: whole minutes since the epoch in base 36. Null for one that is
 * damaged, by the checks of the server's `pushlink.Parse` (a number has no leading zero, the window
 * does not end before it starts), so a link cut short never opens another time range.
 */
export function compactLink(uid: string, fp: string, window: string): AlertLink | null {
  if (!/^[a-z0-9-]{1,40}$/.test(uid) || !FINGERPRINT.test(fp)) return null;
  const m = /^(0|[1-9a-z][0-9a-z]{0,5})\.(0|[1-9a-z][0-9a-z]{0,5})$/.exec(window);
  if (m === null) return null;
  const from = parseInt(m[1] ?? '', 36);
  const to = parseInt(m[2] ?? '', 36);
  if (from > to) return null;
  const iso = (minutes: number) => new Date(minutes * 60_000).toISOString();
  return { uid, alert: { fp, start: from * MIN + LEAD_MS }, from: iso(from), to: iso(to) };
}

/** The first time after what a link's start stands for: a full minute may be a push's, rounded down. */
const startsBy = (start: number): number => start + (start % MIN === 0 ? MIN : 1);

/**
 * The alerts that a link may mean: those of its fingerprint that began at its start, else the one that ran
 * then (a message can tell a later start than the history: see `docs/server/alert-links.md`). It reads to
 * the end before it finds none. One that is over gives way to the run that fires now when the message is
 * still about it. Null: the link names no alert.
 */
export async function alertsOfLink(
  api: Api,
  { uid, alert }: AlertLink,
  now: number,
  signal: AbortSignal,
): Promise<readonly AlertEvent[] | null> {
  if (alert === null) return null;
  const { fp, start } = alert;
  const to = startsBy(start);
  // The server refuses an end that is still to come. A cursor carries the end of its own.
  const ask = { rule: [uid], fp, from: start, limit: PAGE };
  let page = await api.listAlertEvents(to < now ? { ...ask, to } : ask, undefined, signal);
  const all = [...page.items];
  while (page.nextCursor !== undefined) {
    page = await api.listAlertEvents({ ...ask, cursor: page.nextCursor }, undefined, signal);
    all.push(...page.items);
  }
  const began = all.filter((e) => !e.startsBefore && e.start >= start && e.start < to);
  const found = began.length > 0 ? began : all.filter((e) => e.startsBefore || e.start < start);
  const [one] = found;
  if (one?.end === undefined || found.length > 1) return found;
  // When it isn't known whether it goes on, its own page is right as well: it leads to the next.
  const late = new Promise<null>((done) => setTimeout(done, STILL_MS, null));
  const goesOn = await Promise.race([
    stillTold(api, { rule: [uid], fp }, start, to, one.end, signal).catch(() => null),
    late,
  ]);
  return goesOn === null ? found : [goesOn];
}

/**
 * The run that fires now, when messages about it still name the start in `[start, to)` of one that is
 * over: after a pause, or with damping, they go on under the first start (T16-043). Whoever is paged must
 * land there, where the alert can be acknowledged. Null: nothing proves that the message is about it.
 */
async function stillTold(
  api: Api,
  of: Pick<AlertEventQuery, 'rule' | 'fp'>,
  start: number,
  to: number,
  over: number,
  signal: AbortSignal,
): Promise<AlertEvent | null> {
  // The newest start comes first.
  const ask = { ...of, from: over, limit: 1 };
  let page = await api.listAlertEvents(ask, undefined, signal);
  // Pages can be empty: the server looks at so many rows of the rule's other alerts, then answers.
  for (
    let i = 1;
    i < STILL_PAGES && page.items.length === 0 && page.nextCursor !== undefined;
    i += 1
  ) {
    page = await api.listAlertEvents({ ...ask, cursor: page.nextCursor }, undefined, signal);
  }
  const [last] = page.items;
  if (last?.end !== undefined || last === undefined || last.start < to) return null;
  const told = await api.listAlertEventMessages(refOf(last), { limit: 20 }, signal);
  const names = (at: number | undefined): boolean => at !== undefined && at >= start && at < to;
  return told.items.some((m) => m.sentAs === 'firing' && names(m.startsAt)) ||
    names(told.toldBefore?.startsAt)
    ? last
    : null;
}

/**
 * The tenant whose page a link opens. A rule belongs to the organisation, so any tenant shows it:
 * the one that the rule queries when the reader has it, else (no rule, or a rule that could not be
 * read) their default one.
 */
function linkTenant(s: Session, rule: AlertRule | null): string {
  const own = rule?.spec.tenant;
  return s.tenants.some((t) => t.slug === own) && own !== undefined ? own : s.defaultTenant;
}

/**
 * The page of a link: its alert's own, whose address has no range. Of several, or none, the history of
 * the rule, which says so by `alertLink`: their minute with the labels that they share, or the link's range.
 * For a link that names no alert (`alerts` null) the rule's, at the link's range. `rule` null: not read.
 */
export function alertLinkPage(
  s: Session,
  link: AlertLink,
  rule: AlertRule | null,
  alerts: readonly AlertEvent[] | null,
  env: SearchEnv,
): string {
  const tenant = linkTenant(s, rule);
  const [first, second] = alerts ?? [];
  if (first !== undefined && second === undefined) return eventPath(tenant, refOf(first));
  const range = (from: string | null, to: string | null, rest?: readonly SearchParamPair[]) => {
    const given = new URLSearchParams();
    if (from !== null) given.set('from', from);
    if (to !== null) given.set('to', to);
    return contextSearchString(readContextSearch(given, env).search, rest);
  };
  if (alerts === null || link.alert === null) {
    const page = `/t/${tenant}/alerts/rules/${encodeURIComponent(link.uid)}`;
    return page + range(link.from, link.to);
  }
  const history = `/t/${tenant}/alerts/history`;
  if (first === undefined) {
    const said: SearchParamPair[] = [[LINK_NOTICE_KEY, 'missing'], ['rule', link.uid]]; // prettier-ignore
    return history + range(link.from, link.to, said);
  }
  const { start } = link.alert;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const shared = Object.entries(first.labels)
    .filter(([n, v]) => alerts.every((e) => e.labels[n] === v))
    .map(([n, v]): SearchParamPair => ['label', `${n}=${v}`]);
  const said: SearchParamPair[] = [...shared, [LINK_NOTICE_KEY, 'several'], ['rule', link.uid]];
  return history + range(iso(start), iso(startsBy(start)), said);
}

/** The page of a link that names no alert: the rule list. */
export function alertLinkList(s: Session, env: SearchEnv): string {
  const { search } = readContextSearch(new URLSearchParams(), env);
  return `/t/${linkTenant(s, null)}/alerts/rules${contextSearchString(search)}`;
}
