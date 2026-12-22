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
  readonly from: string | null;
  readonly to: string | null;
}

/** Links write instants as epoch milliseconds, the app's addresses as ISO; `now` is the same. */
const instant = (v: string | null): string | null =>
  v !== null && /^\d{1,15}$/.test(v) ? new Date(Number(v)).toISOString() : v;

/** The link of `/alerting/rules/<uid>?fp&from&to`. */
export function fullLink(uid: string, search: URLSearchParams): AlertLink {
  return { uid, from: instant(search.get('from')), to: instant(search.get('to')) };
}

/** The link of `/a/<uid>/<fp>/<window>`: whole minutes since the epoch in base 36. */
export function compactLink(uid: string, window: string): AlertLink | null {
  const m = /^([0-9a-z]{1,6})\.([0-9a-z]{1,6})$/.exec(window);
  if (m === null) return null;
  const at = (i: number) => new Date(parseInt(m[i] ?? '', 36) * 60_000).toISOString();
  return { uid, from: at(1), to: at(2) };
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
