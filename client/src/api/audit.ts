/**
 * The audit log (#992, ENT-018; `docs/server/audit-log.md`): who changed what, for administrators. Only its page loads the client's
 * half (`Api.audit`).
 */
import type { components } from './gen/schema';

type S = components['schemas'];

export type AuditEntry = Readonly<Omit<S['AuditEntry'], 'values'>> & {
  readonly values?: Readonly<Record<string, unknown>>;
};
export interface AuditList {
  readonly items: readonly AuditEntry[];
  /** There are older ones. */
  readonly more: boolean;
}
export type AuditAction = S['AuditAction'];
export type AuditChange = S['AuditChange'];
export type AuditKind = S['AuditKind'];

/** What to leave; all of it holds together, and what is '' leaves everything. */
export interface AuditFilter {
  /** The id of a user or a service account, and of an access token. */
  readonly actor: string;
  readonly token: string;
  readonly change: AuditChange | '';
  readonly kind: AuditKind | '';
  /** One thing, as `kind:id`, or by its own id. */
  readonly resource: string;
  readonly subject: string;
}

/** From `fromMs` on, before `toMs`. */
export interface AuditWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

/** Errors: `unavailable` (`audit.slow` in the detail: it took too long), `forbidden`, `notFound`, `network`. */
export interface AuditApi {
  /** At most 50 older than the entry `before`, or the newest, newest first. */
  list(f: AuditFilter, w: AuditWindow, before?: string, signal?: AbortSignal): Promise<AuditList>;
  /** With its `diff`. */
  entry(id: string, signal?: AbortSignal): Promise<AuditEntry>;
  /** The address of the file with all of them. */
  exportHref(f: AuditFilter, w: AuditWindow, format: 'csv' | 'jsonl'): string;
}
