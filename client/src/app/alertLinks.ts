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
 * `alertLinkPage` alone decides which page a link to an alert opens.
 */
import type { AlertRule, Session } from '../api/types';
import { contextSearchString, readContextSearch, type SearchEnv } from '../state/contextSearch';

/** What a message's link names: the rule, and its time range as time expressions, if it has one. */
export interface AlertLink {
  readonly uid: string;
  /** The alert's fingerprint; null: the link names no alert. */
  readonly fp: string | null;
  readonly from: string | null;
  readonly to: string | null;
}

/** Links write instants as epoch milliseconds, the app's addresses as ISO; `now` is the same. */
const instant = (v: string | null): string | null =>
  v !== null && /^\d{1,15}$/.test(v) ? new Date(Number(v)).toISOString() : v;

/** The link of `/alerting/rules/<uid>?fp&from&to`. */
export function fullLink(uid: string, search: URLSearchParams): AlertLink {
  return { uid, fp: null, from: instant(search.get('from')), to: instant(search.get('to')) };
}

/**
 * The link of `/a/<uid>/<fp>/<window>`: whole minutes since the epoch in base 36. Null for one that is
 * damaged, by the checks of the server's `pushlink.Parse` (a number has no leading zero, the window
 * does not end before it starts), so a link cut short never opens another time range.
 */
export function compactLink(uid: string, fp: string, window: string): AlertLink | null {
  if (!/^[a-z0-9-]{1,40}$/.test(uid) || !/^[0-9a-f]{16}$/.test(fp)) return null;
  const m = /^(0|[1-9a-z][0-9a-z]{0,5})\.(0|[1-9a-z][0-9a-z]{0,5})$/.exec(window);
  if (m === null) return null;
  const from = parseInt(m[1] ?? '', 36);
  const to = parseInt(m[2] ?? '', 36);
  if (from > to) return null;
  const iso = (minutes: number) => new Date(minutes * 60_000).toISOString();
  return { uid, fp: null, from: iso(from), to: iso(to) };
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

/** The page of a link to an alert: its rule's, at the link's time range. `rule` null: not read. */
export function alertLinkPage(
  s: Session,
  link: AlertLink,
  rule: AlertRule | null,
  env: SearchEnv,
): string {
  const given = new URLSearchParams();
  if (link.from !== null) given.set('from', link.from);
  if (link.to !== null) given.set('to', link.to);
  const { search } = readContextSearch(given, env);
  const page = `/t/${linkTenant(s, rule)}/alerts/rules/${encodeURIComponent(link.uid)}`;
  return page + contextSearchString(search);
}

/** The page of a link that names no alert: the rule list. */
export function alertLinkList(s: Session, env: SearchEnv): string {
  const { search } = readContextSearch(new URLSearchParams(), env);
  return `/t/${linkTenant(s, null)}/alerts/rules${contextSearchString(search)}`;
}
