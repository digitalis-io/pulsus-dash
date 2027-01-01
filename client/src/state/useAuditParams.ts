/**
 * What the audit log shows (#992), in the address: the filters, under the names that the API has for them, and `entry`, the one
 * that is open. Each is written only when set.
 */
import { useCallback, useMemo } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { AuditChange, AuditFilter, AuditKind } from '../api/audit';
import { contextSearchString, type SearchParamPair } from './contextSearch';
import { useTimeContext } from './useTimeContext';

export interface AuditParams extends AuditFilter {
  /** The id of the entry that is open. */
  readonly entry: string;
}

/** In the order of the page. */
export const AUDIT_CHANGES = [
  'create',
  'change',
  'delete',
  'restore',
  'alert',
  'access',
  'system',
] as const satisfies readonly AuditChange[];
export const AUDIT_KINDS = [
  'board',
  'folder',
  'saved_query',
  'alert_rule',
  'alert_instance',
  'silence',
  'incident',
  'contact_point',
  'notification_template',
  'notification_policy',
  'annotation',
  'user',
  'service_account',
  'token',
  'secret',
  'data_key',
  'redaction_policy',
  'retention_policy',
  'organisation',
] as const satisfies readonly AuditKind[];

export const NO_AUDIT_FILTER: AuditFilter = Object.freeze({
  actor: '',
  token: '',
  change: '',
  kind: '',
  resource: '',
  subject: '',
});
const KEYS = ['actor', 'token', 'change', 'kind', 'resource', 'subject', 'entry'] as const;

const NAME = /^[\w-]{1,64}$/;
const ID = /^[0-9]{1,17}$/;
/** As long as the server takes the id in a `resource`, in bytes. */
const RESOURCE_ID = 200;
function isResource(s: string): boolean {
  const kind = AUDIT_KINDS.find((k) => s.startsWith(`${k}:`));
  const n = kind === undefined ? 0 : new TextEncoder().encode(s.slice(kind.length + 1)).length;
  return n >= 1 && n <= RESOURCE_ID;
}

/** What can't be one counts as absent. */
export function readAuditParams(rest: readonly SearchParamPair[]): AuditParams {
  const get = (k: string): string => rest.find(([key]) => key === k)?.[1] ?? '';
  const only = (k: string, like: RegExp): string => (like.test(get(k)) ? get(k) : '');
  return {
    actor: only('actor', NAME),
    token: only('token', NAME),
    change: AUDIT_CHANGES.find((c) => c === get('change')) ?? '',
    kind: AUDIT_KINDS.find((k) => k === get('kind')) ?? '',
    resource: isResource(get('resource')) ? get('resource') : '',
    subject: only('subject', NAME),
    entry: only('entry', ID),
  };
}

export function writeAuditParams(
  rest: readonly SearchParamPair[],
  p: AuditParams,
): SearchParamPair[] {
  const known: readonly string[] = KEYS;
  const out = rest.filter(([k]) => !known.includes(k));
  for (const k of KEYS) if (p[k] !== '') out.push([k, p[k]]);
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

export function useAuditParams(): {
  readonly params: AuditParams;
  readonly set: (p: Partial<AuditParams>, o?: { readonly replace: boolean }) => void;
} {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const params = useMemo(() => readAuditParams(rest), [rest]);
  const set = useCallback(
    (p: Partial<AuditParams>, o = { replace: false }): void => {
      const next = writeAuditParams(rest, { ...params, ...p });
      void navigate(pathname + contextSearchString(search, next), o);
    },
    [search, rest, params, navigate, pathname],
  );
  return useMemo(() => ({ params, set }), [params, set]);
}
