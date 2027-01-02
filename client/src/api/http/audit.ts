/** The routes of the audit log (#992) for `HttpApi`, loaded with its page. */
import type { Client } from 'openapi-fetch';
import {
  isWholeExport,
  type AuditApi,
  type AuditCheck,
  type AuditCopy,
  type AuditEntry,
  type AuditFilter,
  type AuditFormat,
  type AuditKept,
  type AuditList,
  type AuditWindow,
} from '../audit';
import type { paths } from '../gen/schema';
import { ApiError } from '../types';
import { call, sig } from './contacts';

const ROUTE = '/api/dash/v1/audit';
const KEPT = '/api/dash/v1/retention';
const query = ({ change, kind, ...one }: AuditFilter, w: AuditWindow) => ({
  ...Object.fromEntries(Object.entries(one).filter(([, v]) => v !== '')),
  ...(change === '' ? {} : { change: [change] }),
  ...(kind === '' ? {} : { kind: [kind] }),
  from: Math.floor(w.fromMs),
  ...(w.toMs === null ? {} : { to: Math.ceil(w.toMs) }),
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

  async export(
    f: AuditFilter,
    w: AuditWindow,
    format: AuditFormat,
    signal?: AbortSignal,
  ): Promise<Blob> {
    const cut = new ApiError('network', 'the export was broken off', {
      detail: { hint: { reason: 'cut' } },
    });
    const body = await call(() =>
      this.client.GET(`${ROUTE}/export`, {
        params: { query: { ...query(f, w), format } },
        parseAs: 'stream',
        ...sig(signal),
      }),
    );
    // The browser holds the file, on its disk when it is large.
    const file = await new Response(body).blob().catch((e: unknown) => {
      throw signal?.aborted === true ? e : cut;
    });
    if (!(await isWholeExport(file, format))) throw cut;
    return file;
  }

  async kept(signal?: AbortSignal): Promise<AuditKept> {
    const all = await call(() => this.client.GET(KEPT, sig(signal)));
    const own = all.domains.find((p) => p.domain === 'audit');
    if (own === undefined) throw new ApiError('badResponse', 'no retention of the audit log');
    return own;
  }

  async keep(months: number, confirm?: string): Promise<AuditKept> {
    const r = await call(() =>
      this.client.PUT(`${KEPT}/{domain}`, {
        params: { path: { domain: 'audit' } },
        body: { class: months, ...(confirm === undefined ? {} : { confirm }) },
      }),
    );
    return r.policy;
  }

  check(
    { after, expect }: { after?: string | undefined; expect?: string | undefined },
    signal?: AbortSignal,
  ): Promise<AuditCheck> {
    const body = {
      ...(after === undefined ? {} : { after }),
      ...(expect === undefined ? {} : { expect }),
    };
    return call(() => this.client.POST(`${ROUTE}/check`, { body, ...sig(signal) }));
  }

  copy(signal?: AbortSignal): Promise<AuditCopy> {
    return call(() => this.client.GET(`${ROUTE}/copy`, sig(signal)));
  }
}
