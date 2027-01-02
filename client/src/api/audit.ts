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
export type AuditCheck = Readonly<S['AuditCheck']>;
/** How the copy of the log at a PulsusDB goes. */
export type AuditCopy = Readonly<S['AuditCopy']>;
export type AuditKept = Readonly<S['RetentionPolicy']>;
export type AuditAction = S['AuditAction'];
export type AuditChange = S['AuditChange'];
export type AuditKind = S['AuditKind'];

const END: Readonly<Record<AuditFormat, RegExp>> = {
  csv: /^end,\d+,*$/,
  jsonl: /^\{"end":true,"entries":\d+\}$/,
};
/** Both forms end with a line that says so. Not every way from the server shows that the connection was cut. */
export async function isWholeExport(file: Blob, format: AuditFormat): Promise<boolean> {
  const tail = await file.slice(-200).text();
  return END[format].test(tail.trimEnd().split('\n').at(-1) ?? '');
}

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

export type AuditFormat = 'csv' | 'jsonl';

/** From `fromMs` on, before `toMs`; null: up to the newest. */
export interface AuditWindow {
  readonly fromMs: number;
  readonly toMs: number | null;
}

/** Errors: `unavailable` (`audit.slow` in the detail: it took too long), `forbidden`, `notFound`, `network`. */
export interface AuditApi {
  /** At most 50 older than the entry `before`, or the newest, newest first. */
  list(f: AuditFilter, w: AuditWindow, before?: string, signal?: AbortSignal): Promise<AuditList>;
  /** With its `diff`. */
  entry(id: string, signal?: AbortSignal): Promise<AuditEntry>;
  /**
   * The file with all of them, and only a whole one. Errors besides: `network` with the hint `cut` when it was broken off, and
   * the hint `audit.export.busy` while the server writes another.
   */
  export(f: AuditFilter, w: AuditWindow, format: AuditFormat, signal?: AbortSignal): Promise<Blob>;
  /** How long the log is kept; for who holds `retention.write`, as is `keep`. */
  kept(signal?: AbortSignal): Promise<AuditKept>;
  /**
   * Keeps it for so many months. A shorter time is a `conflict` first, whose hint (`askedOf`) says what goes and has the text that
   * confirms just that.
   */
  keep(months: number, confirm?: string): Promise<AuditKept>;
  /**
   * Whether a part of the log is as it was written: from the oldest entry, or after `next` of the part before. `expect`: a hash that
   * somebody noted. Errors besides: `invalid`, when that entry isn't there any more, and the hint `audit.check.busy`.
   */
  check(
    q: { readonly after?: string | undefined; readonly expect?: string | undefined },
    signal?: AbortSignal,
  ): Promise<AuditCheck>;
  /** How the copy of the log goes, if the servers send one. */
  copy(signal?: AbortSignal): Promise<AuditCopy>;
}
