/** `unit:audit-api` (#992, ENT-018): what is asked of the server, and an export that is given only when it is whole. */
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { AuditFilter } from './audit';
import type { paths } from './gen/schema';
import { HttpApi } from './HttpApi';
import { HttpAudit } from './http/audit';

const NONE: AuditFilter = {
  actor: '',
  token: '',
  change: '',
  kind: '',
  resource: '',
  subject: '',
};
const W = { fromMs: 1000.4, toMs: 2000.4 };

function audit(answer: (signal: AbortSignal) => Response) {
  const asked: string[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (r: Request) => {
      asked.push(decodeURIComponent(r.url.replace('http://localhost/api/dash/v1/audit', '')));
      return Promise.resolve(answer(r.signal));
    },
  });
  return { api: new HttpAudit(client), asked, client };
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
/** A body of these pieces, and then a connection that is cut, if `isCut`. */
const pieces = (all: readonly string[], isCut = false) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of all) c.enqueue(new TextEncoder().encode(p));
        if (isCut) c.error(new TypeError('network error'));
        else c.close();
      },
    }),
  );

describe('unit:audit-api', () => {
  it('asks with the filters that are set, for the whole of the time, and page after page', async () => {
    const { api, asked, client } = audit(() => json({ items: [], more: false }));
    await api.list(NONE, W);
    await api.list(
      { ...NONE, actor: 'u-1', change: 'delete', kind: 'board' },
      { ...W, toMs: null },
      '77',
    );
    await api.list({ ...NONE, token: 't-1', resource: 'alert_rule:a b' }, W);
    await (await new HttpApi(client).audit()).list({ ...NONE, subject: 's-1' }, W);
    await api.entry('77');
    expect(asked).toEqual([
      '?from=1000&to=2001',
      '?actor=u-1&change=delete&kind=board&from=1000&before=77',
      '?token=t-1&resource=alert_rule:a b&from=1000&to=2001',
      '?subject=s-1&from=1000&to=2001',
      '/77',
    ]);
  });

  it('gives an export that ends with its last line', async () => {
    const rows = ['id,diff\n', '5,"a\nend,1"\n', 'end,1,\n'];
    const { api, asked } = audit(() => pieces(rows));
    const file = await api.export({ ...NONE, kind: 'user' }, W, 'csv');
    expect(await file.text()).toBe(rows.join(''));
    expect(asked).toEqual(['/export?kind=user&from=1000&to=2001&format=csv']);
    const lines = audit(() => pieces(['{"id":"5"}\n', '{"end":true,"entries":1}\n']));
    expect((await lines.api.export(NONE, W, 'jsonl')).size).toBe(36);
  });

  it.each([
    ['csv', 'the connection is cut', ['id\n', '5\n'], true],
    ['csv', 'a proxy ends it as if it were whole', ['id\n', '5,x'], false],
    ['jsonl', 'a proxy ends it as if it were whole', ['{"id":"5"}\n'], false],
    ['jsonl', 'nothing came at all', [], false],
  ] as const)('gives no %s file when %s', async (format, _, rows, isCut) => {
    const { api } = audit(() => pieces(rows, isCut));
    await expect(api.export(NONE, W, format)).rejects.toMatchObject({
      kind: 'network',
      detail: { hint: { reason: 'cut' } },
    });
  });

  it('says why an export was refused, and ends one that nobody wants any more', async () => {
    const busy = {
      error: { code: 'unavailable', message: 'm', hint: { reason: 'audit.export.busy' } },
    };
    await expect(audit(() => json(busy, 429)).api.export(NONE, W, 'csv')).rejects.toMatchObject({
      detail: { hint: { reason: 'audit.export.busy' } },
    });
    const own = new AbortController();
    const { api } = audit((signal) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          signal.addEventListener('abort', () => {
            c.error(signal.reason);
          });
        },
      });
      queueMicrotask(() => {
        own.abort();
      });
      return new Response(body);
    });
    await expect(api.export(NONE, W, 'csv', own.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
