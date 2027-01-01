/** The routes of the audit log (#992) for `HttpApi`, loaded with its page. */
import type { Client } from 'openapi-fetch';
import type { AuditApi, AuditEntry, AuditFilter, AuditList, AuditWindow } from '../audit';
import type { paths } from '../gen/schema';
import { call, sig } from './contacts';

const ROUTE = '/api/dash/v1/audit';
const query = ({ change, kind, ...one }: AuditFilter, w: AuditWindow) => ({
  ...Object.fromEntries(Object.entries(one).filter(([, v]) => v !== '')),
  ...(change === '' ? {} : { change: [change] }),
  ...(kind === '' ? {} : { kind: [kind] }),
  from: Math.floor(w.fromMs),
  to: Math.ceil(w.toMs),
});

export class HttpAudit implements AuditApi {
  constructor(private readonly client: Client<paths>) {}

  list(f: AuditFilter, w: AuditWindow, before?: string, signal?: AbortSignal): Promise<AuditList> {
    const q = { ...query(f, w), ...(before === undefined ? {} : { before }) };
    return call(() => this.client.GET(ROUTE, { params: { query: q }, ...sig(signal) }));
  }

  entry(id: string, signal?: AbortSignal): Promise<AuditEntry> {
    return call(() =>
      this.client.GET(`${ROUTE}/{id}`, { params: { path: { id } }, ...sig(signal) }),
    );
  }

  exportHref(f: AuditFilter, w: AuditWindow, format: 'csv' | 'jsonl'): string {
    const q = new URLSearchParams({ format });
    for (const [k, v] of Object.entries(query(f, w))) q.append(k, String(v));
    return `${ROUTE}/export?${q.toString()}`;
  }
}
