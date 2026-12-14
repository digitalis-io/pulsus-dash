/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { AlertRuleSpec } from '../alerts/spec';
import type { Api } from './Api';
import type { paths } from './gen/schema';
import { HttpApi } from './HttpApi';
import {
  ApiError,
  ExportTooBroadError,
  ForbiddenError,
  ImportChangedError,
  ImportRefusedError,
  ImportSyntaxError,
  ImportTooBroadError,
  RuleConflictError,
  RuleManagedError,
  conflictReason,
  type PreviewDraft,
} from './types';

const SPEC = JSON.parse(
  readFileSync(
    join(process.cwd(), '..', 'wire', 'fixtures', 'alert-rule-spec', 'valid-standalone.json'),
    'utf8',
  ),
) as AlertRuleSpec;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function api(fake: (req: Request) => Promise<Response>): { api: Api; requests: Request[] } {
  const requests: Request[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (req: Request) => {
      requests.push(req.clone());
      return fake(req);
    },
  });
  return { api: new HttpApi(client), requests };
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('the promise resolved');
}

const wireRule = (version: number) => ({
  uid: 'k3v9q2x7m1p0ab',
  title: SPEC.title,
  kind: 'threshold',
  severity: 'SEV2',
  version,
  updatedAt: '2026-12-02T10:00:00.123456Z',
  updatedBy: { kind: 'local', name: 'Local user' },
  links: { count: 0 },
  etag: String(version),
  schemaVersion: 1,
  spec: SPEC,
  linkStatus: [],
});

const err = (code: string, fields?: { pointer: string; message_key: string }[]) => ({
  error: { code, message: code, ...(fields === undefined ? {} : { fields }) },
});

describe('rule routes (#528 §3.1, ALR-099)', () => {
  it('creates, saves and deletes with the envelope and If-Match', async () => {
    const { api: a, requests } = api((req) => {
      if (req.method === 'POST') return Promise.resolve(json(201, wireRule(1)));
      if (req.method === 'PUT')
        return Promise.resolve(json(200, { rule: wireRule(4), changed: true }));
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    const created = await a.createAlertRule(SPEC);
    expect(created.version).toBe(1);
    expect(created.spec).toEqual(SPEC);
    expect(await requests[0]?.json()).toEqual({ spec: SPEC });
    expect(new URL(requests[0]?.url ?? '').pathname).toBe('/api/dash/v1/alerting/rules');
    const saved = await a.saveAlertRule('k3v9q2x7m1p0ab', '3', SPEC);
    expect(saved.changed).toBe(true);
    expect(saved.rule.etag).toBe('4');
    expect(requests[1]?.headers.get('If-Match')).toBe('"3"');
    expect(await requests[1]?.json()).toEqual({ spec: SPEC });
    await a.deleteAlertRule('k3v9q2x7m1p0ab', '4');
    expect(requests[2]?.method).toBe('DELETE');
    expect(requests[2]?.headers.get('If-Match')).toBe('"4"');
  });

  it('lists with the filters given and maps the page', async () => {
    const { api: a, requests } = api(() =>
      Promise.resolve(
        json(200, {
          items: [],
          nextCursor: 'AQ',
          facets: { linked: 1, standalone: 2 },
          applied: { q: 'x' },
        }),
      ),
    );
    expect(await a.listAlertRules({ q: 'x', link: 'standalone', cursor: 'c1' })).toEqual({
      items: [],
      nextCursor: 'AQ',
      facets: { linked: 1, standalone: 2 },
    });
    const u = new URL(requests[0]?.url ?? '');
    expect([
      u.searchParams.get('q'),
      u.searchParams.get('link'),
      u.searchParams.get('cursor'),
    ]).toEqual(['x', 'standalone', 'c1']);
    const second = api(() =>
      Promise.resolve(json(200, { items: [], facets: { linked: 0, standalone: 0 }, applied: {} })),
    );
    expect((await second.api.listAlertRules({})).nextCursor).toBeNull();
    expect(new URL(second.requests[0]?.url ?? '').search).toBe('');
  });

  it('listAlertRules encodes filters, and the filter options (#529 §3.5)', async () => {
    const { api: a, requests } = api(() =>
      Promise.resolve(json(200, { items: [], facets: { linked: 0, standalone: 0 }, applied: {} })),
    );
    await a.listAlertRules({
      board: 'b',
      folder: 'f',
      kind: ['threshold', 'absence'],
      severity: ['SEV1'],
      team: 't',
    });
    const u = new URL(requests[0]?.url ?? '');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      board: 'b',
      folder: 'f',
      kind: 'threshold,absence',
      severity: 'SEV1',
      team: 't',
    });
    const opts = api(() =>
      Promise.resolve(
        json(200, {
          items: [
            { value: 'co-06', label: 'Checkout', detail: 'Root · co-06' },
            { value: 'a', label: 'a' },
          ],
          next: 'n2',
        }),
      ),
    );
    expect(await opts.api.ruleFilterOptions('board', 'co', 'c1')).toEqual({
      items: [
        { value: 'co-06', label: 'Checkout', detail: 'Root · co-06' },
        { value: 'a', label: 'a' },
      ],
      next: 'n2',
    });
    const ou = new URL(opts.requests[0]?.url ?? '');
    expect(ou.pathname).toBe('/api/dash/v1/alerting/rule-filter-options');
    expect(ou.search).toBe('?cursor=c1&field=board&q=co');
    const last = api(() => Promise.resolve(json(200, { items: [] })));
    expect(await last.api.ruleFilterOptions('team', '', null)).toEqual({ items: [], next: null });
    expect(new URL(last.requests[0]?.url ?? '').search).toBe('?field=team');
  });

  it('passes the previous release list items through without state (review r1 #3)', async () => {
    const recorded: unknown = JSON.parse(
      readFileSync(
        join(process.cwd(), 'src', 'api', 'testdata', 'rule-list-schema15.json'),
        'utf8',
      ),
    );
    const old = api(() => Promise.resolve(json(200, recorded)));
    const page = await old.api.listAlertRules({ state: ['firing'] });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.state).toBeUndefined();
    expect(page.items[0]?.counts).toBeUndefined();
    expect(new URL(old.requests[0]?.url ?? '').searchParams.get('state')).toBe('firing');
  });

  it('maps errors', async () => {
    const conflict = api(() =>
      Promise.resolve(
        json(409, {
          error: { code: 'conflict', message: 'changed' },
          current: wireRule(5),
          submitted: SPEC,
        }),
      ),
    );
    const c = await rejection(conflict.api.saveAlertRule('k3v9q2x7m1p0ab', '3', SPEC));
    expect(c).toBeInstanceOf(RuleConflictError);
    expect((c as RuleConflictError).current.version).toBe(5);
    expect((c as RuleConflictError).submitted).toEqual(SPEC);

    const invalid = api(() =>
      Promise.resolve(
        json(400, err('invalid', [{ pointer: '/interval', message_key: 'rule.interval.min' }])),
      ),
    );
    const i = await rejection(invalid.api.createAlertRule(SPEC));
    expect(i).toBeInstanceOf(ApiError);
    expect((i as ApiError).kind).toBe('invalid');
    expect((i as ApiError).fields).toEqual([
      { pointer: '/interval', messageKey: 'rule.interval.min' },
    ]);

    const kinds: [number, string][] = [
      [403, 'scopeDenied'],
      [404, 'notFound'],
      [429, 'busy'],
      [503, 'unavailable'],
      [500, 'unknown'],
    ];
    for (const [status, kind] of kinds) {
      const r = api(() =>
        Promise.resolve(json(status, err('x'), status === 429 ? { 'Retry-After': '7' } : {})),
      );
      const e = await rejection(r.api.createAlertRule(SPEC));
      expect((e as ApiError).kind, String(status)).toBe(kind);
      if (status === 429) expect((e as ApiError).detail.hint?.['retryAfter']).toBe('7');
    }
    const net = api(() => Promise.reject(new TypeError('fetch failed')));
    expect(((await rejection(net.api.createAlertRule(SPEC))) as ApiError).kind).toBe('network');
  });

  it('sends the Idempotency-Key and maps a reused key (#629)', async () => {
    const { api: a, requests } = api(() => Promise.resolve(json(201, wireRule(1))));
    const first = await a.createAlertRule(SPEC, 'draft-key-1');
    expect(requests[0]?.headers.get('Idempotency-Key')).toBe('draft-key-1');
    expect(first.replayed).toBeUndefined();
    const replay = api(() =>
      Promise.resolve(json(201, wireRule(1), { 'Idempotent-Replayed': 'true' })),
    );
    expect((await replay.api.createAlertRule(SPEC, 'draft-key-1')).replayed).toBe(true);
    await a.createAlertRule(SPEC);
    expect(requests[1]?.headers.get('Idempotency-Key')).toBeNull();
    const reused = api(() =>
      Promise.resolve(
        json(422, {
          error: {
            code: 'conflict',
            message: 'Idempotency-Key was used with another request',
            hint: { reason: 'idempotency_key_reused' },
          },
        }),
      ),
    );
    const e = await rejection(reused.api.createAlertRule(SPEC, 'k'));
    expect(e).toBeInstanceOf(ApiError);
    expect(e).not.toBeInstanceOf(RuleConflictError);
    expect((e as ApiError).kind).toBe('conflict');
    expect((e as ApiError).detail.hint?.['reason']).toBe('idempotency_key_reused');
  });

  it('paused create, pause, resume and pin (#627 §3.2)', async () => {
    const { api: a, requests } = api((req) =>
      Promise.resolve(
        req.url.endsWith('/alerting/rules') || req.url.includes('/alerting/rules?')
          ? json(201, wireRule(1))
          : json(200, { rule: wireRule(2), changed: true }, { ETag: '"2"' }),
      ),
    );
    await a.createAlertRule(SPEC, 'k-1', { paused: true });
    expect(new URL(requests[0]?.url ?? '').search).toBe('?paused=true');
    expect(requests[0]?.headers.get('Idempotency-Key')).toBe('k-1');
    await a.createAlertRule(SPEC);
    expect(new URL(requests[1]?.url ?? '').search).toBe('');
    const uid = 'k3v9q2x7m1p0ab';
    expect((await a.pauseAlertRule(uid, '1')).rule.version).toBe(2);
    expect(requests[2]?.method).toBe('POST');
    expect(new URL(requests[2]?.url ?? '').pathname).toBe(
      `/api/dash/v1/alerting/rules/${uid}/pause`,
    );
    expect(requests[2]?.headers.get('If-Match')).toBe('"1"');
    await a.resumeAlertRule(uid, '2');
    expect(new URL(requests[3]?.url ?? '').pathname).toBe(
      `/api/dash/v1/alerting/rules/${uid}/resume`,
    );
    expect(requests[3]?.headers.get('If-Match')).toBe('"2"');
    await a.pinAlertRuleLink(uid, '2', { board: 'checkout', newPanel: true });
    expect(new URL(requests[4]?.url ?? '').pathname).toBe(
      `/api/dash/v1/alerting/rules/${uid}/links`,
    );
    expect(requests[4]?.headers.get('If-Match')).toBe('"2"');
    expect(await requests[4]?.json()).toEqual({ board: 'checkout', newPanel: true });
    const refused = api(() =>
      Promise.resolve(
        json(400, err('invalid', [{ pointer: '/newPanel', message_key: 'rule.pin.newPanel.ref' }])),
      ),
    );
    const e = await rejection(
      refused.api.pinAlertRuleLink(uid, '2', { board: 'b', newPanel: true }),
    );
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).fields).toEqual([
      { pointer: '/newPanel', messageKey: 'rule.pin.newPanel.ref' },
    ]);
    const stale = api(() =>
      Promise.resolve(json(409, { ...err('conflict'), current: wireRule(3) })),
    );
    expect(await rejection(stale.api.pauseAlertRule(uid, '1'))).toBeInstanceOf(RuleConflictError);
  });

  it('detachAlertRuleLink (#530 §3.6): DELETE …/links/{board}/{panel}, 200 or 204', async () => {
    const { api: a, requests } = api(() =>
      Promise.resolve(json(200, { rule: wireRule(8), changed: true }, { ETag: '"8"' })),
    );
    const saved = await a.detachAlertRuleLink('k3v9q2x7m1p0ab', '7', 'b', 'p');
    expect(requests[0]?.method).toBe('DELETE');
    expect(new URL(requests[0]?.url ?? '').pathname).toBe(
      '/api/dash/v1/alerting/rules/k3v9q2x7m1p0ab/links/b/p',
    );
    expect(requests[0]?.headers.get('If-Match')).toBe('"7"');
    expect(saved).toMatchObject({ kind: 'saved', changed: true, etag: '8' });
    expect(saved.kind === 'saved' ? saved.rule.version : 0).toBe(8);

    const gone = api(() => Promise.resolve(new Response(null, { status: 204 })));
    expect(await gone.api.detachAlertRuleLink('k3v9q2x7m1p0ab', null, 'b', 'p')).toEqual({
      kind: 'detached',
    });
    expect(gone.requests[0]?.headers.get('If-Match')).toBeNull();

    const stale = api(() =>
      Promise.resolve(
        json(409, { error: { code: 'conflict', message: 'changed' }, current: wireRule(9) }),
      ),
    );
    const c = await rejection(stale.api.detachAlertRuleLink('k3v9q2x7m1p0ab', '7', 'b', 'p'));
    expect(c).toBeInstanceOf(RuleConflictError);
    expect((c as RuleConflictError).current.etag).toBe('9');

    const managed = api(() =>
      Promise.resolve(
        json(409, {
          error: { code: 'conflict', message: 'managed', hint: { reason: 'managed' } },
        }),
      ),
    );
    const m = await rejection(managed.api.detachAlertRuleLink('k3v9q2x7m1p0ab', null, 'b', 'p'));
    expect(m).toBeInstanceOf(RuleManagedError);
    expect(m).not.toBeInstanceOf(RuleConflictError);

    const denied = api(() =>
      Promise.resolve(
        json(403, {
          error: {
            code: 'forbidden',
            message: 'forbidden',
            hint: {
              reason: 'alert.rule.write|board.write',
              request_access: { owner_team: 'payments' },
            },
          },
        }),
      ),
    );
    const f = await rejection(denied.api.detachAlertRuleLink('k3v9q2x7m1p0ab', '7', 'b', 'p'));
    expect(f).toBeInstanceOf(ForbiddenError);
    expect((f as ForbiddenError).permission).toBe('alert.rule.write|board.write');
    expect((f as ForbiddenError).requestAccess).toEqual({ owner_team: 'payments' });

    const missing = api(() => Promise.resolve(json(404, err('not_found'))));
    const n = await rejection(missing.api.detachAlertRuleLink('k3v9q2x7m1p0ab', null, 'b', 'p'));
    expect((n as ApiError).kind).toBe('notFound');
  });

  it('drift and resync routes (#674 §3.2, T16-036)', async () => {
    const hash = `sha256:${'ab'.repeat(32)}`;
    const wireDrift = {
      link: { board: 'b', panel: 'p', state: 'drifted', drift: 'panel' },
      boardVersion: 43,
      source: { boardVersion: 42, queryHash: hash },
      ruleHash: hash,
      panelHash: hash,
      refs: [
        {
          ref: 'A',
          rule: { lang: 'promql', text: 'a' },
          panel: { lang: 'promql', text: 'b' },
          same: false,
        },
      ],
    };
    const read = api(() => Promise.resolve(json(200, wireDrift, { ETag: '"7"' })));
    const d = await read.api.getAlertRuleLinkDrift('k3v9q2x7m1p0ab', 'b', 'p');
    expect(read.requests[0]?.method).toBe('GET');
    expect(new URL(read.requests[0]?.url ?? '').pathname).toBe(
      '/api/dash/v1/alerting/rules/k3v9q2x7m1p0ab/links/b/p/drift',
    );
    expect(d.etag).toBe('7');
    expect(d.boardVersion).toBe(43);
    expect(d.refs[0]?.panel?.text).toBe('b');

    const post = api(() =>
      Promise.resolve(json(200, { rule: wireRule(8), changed: true }, { ETag: '"8"' })),
    );
    const saved = await post.api.resyncAlertRuleLink('k3v9q2x7m1p0ab', '7', 'b', 'p', {
      boardVersion: 43,
      panelHash: hash,
    });
    expect(post.requests[0]?.method).toBe('POST');
    expect(new URL(post.requests[0]?.url ?? '').pathname).toBe(
      '/api/dash/v1/alerting/rules/k3v9q2x7m1p0ab/links/b/p/resync',
    );
    expect(post.requests[0]?.headers.get('If-Match')).toBe('"7"');
    expect(await post.requests[0]?.text()).toBe(
      `{"expect":{"boardVersion":43,"panelHash":"${hash}"}}`,
    );
    expect([saved.rule.version, saved.changed]).toEqual([8, true]);

    const send = (status: number, body: unknown) =>
      rejection(
        api(() => Promise.resolve(json(status, body))).api.resyncAlertRuleLink(
          'k3v9q2x7m1p0ab',
          '7',
          'b',
          'p',
          { boardVersion: 43, panelHash: hash },
        ),
      );
    const stale = await send(409, {
      error: { code: 'conflict', message: 'changed' },
      current: wireRule(9),
    });
    expect(stale).toBeInstanceOf(RuleConflictError);
    expect(conflictReason(stale)).toBeNull();
    for (const reason of ['unlinked', 'panelChanged'] as const) {
      const e = await send(409, { error: { code: 'conflict', message: reason, hint: { reason } } });
      expect((e as ApiError).kind).toBe('conflict');
      expect(conflictReason(e)).toBe(reason);
    }
    const managed = await send(409, {
      error: { code: 'conflict', message: 'managed', hint: { reason: 'managed' } },
    });
    expect(managed).toBeInstanceOf(RuleManagedError);
    expect(conflictReason(managed)).toBeNull();
    const denied = await send(403, {
      error: {
        code: 'forbidden',
        message: 'forbidden',
        hint: { reason: 'board.read', request_access: { board: 'b' } },
      },
    });
    expect(denied).toBeInstanceOf(ForbiddenError);
    expect((denied as ForbiddenError).permission).toBe('board.read');
  });

  it('exportAlertRules builds the query and maps 422', async () => {
    const text = '---\napiVersion: "dash.pulsus.io/v1"\n';
    const { api: a, requests } = api((req) => {
      const u = new URL(req.url);
      if (u.searchParams.get('team') === 'a') {
        return Promise.resolve(
          new Response(text, {
            status: 200,
            headers: { 'Content-Type': 'application/yaml; charset=utf-8' },
          }),
        );
      }
      if (u.searchParams.get('team') === 'big') {
        return Promise.resolve(
          json(422, {
            error: {
              code: 'too_broad',
              message: 'too broad',
              hint: { reason: 'export.tooLarge', count: 400, maxBytes: 16_777_216 },
            },
          }),
        );
      }
      if (u.searchParams.get('team') === 'down') {
        return Promise.resolve(json(503, err('unavailable')));
      }
      return Promise.resolve(
        json(422, {
          error: {
            code: 'too_broad',
            message: 'too broad',
            hint: { reason: 'export.tooMany', count: 812, max: 500 },
          },
        }),
      );
    });
    expect(await a.exportAlertRules({ team: 'a', link: 'linked' })).toBe(text);
    expect(requests[0]?.url).toBe(
      'http://localhost/api/dash/v1/alerting/rules/export?link=linked&team=a',
    );
    const many = await rejection(a.exportAlertRules({}));
    expect(many).toBeInstanceOf(ExportTooBroadError);
    expect(many).toMatchObject({
      kind: 'tooBroad',
      reason: 'export.tooMany',
      count: 812,
      max: 500,
    });
    const large = await rejection(a.exportAlertRules({ team: 'big' }));
    expect(large).toMatchObject({
      reason: 'export.tooLarge',
      count: 400,
      max: 16_777_216,
    });
    const down = await rejection(a.exportAlertRules({ team: 'down' }));
    expect(down).toBeInstanceOf(ApiError);
    expect(down).toMatchObject({ kind: 'unavailable' });
  });

  it('importAlertRules request and errors', async () => {
    const yaml = '---\napiVersion: "dash.pulsus.io/v1"\n';
    const digest = `sha256:${'ab'.repeat(32)}`;
    const report = {
      dryRun: true,
      committable: true,
      digest,
      counts: { create: 1, update: 0, unchanged: 0, restore: 0, refused: 0 },
      items: [{ index: 0, line: 1, uid: 'cpu-hot', title: 'CPU hot', action: 'create' }],
    };
    let answer: () => Response = () => json(200, report);
    const { api: a, requests } = api(() => Promise.resolve(answer()));
    expect(await a.importAlertRules(yaml, { dryRun: true })).toEqual(report);
    const dry = requests[0];
    expect(dry?.method).toBe('POST');
    expect(dry?.url).toBe('http://localhost/api/dash/v1/alerting/rules/import?dryRun=true');
    expect(dry?.headers.get('Content-Type')).toBe('application/yaml');
    expect(await dry?.text()).toBe(yaml);
    await a.importAlertRules(yaml, { dryRun: false, digest });
    expect(requests[1]?.url).toBe(
      `http://localhost/api/dash/v1/alerting/rules/import?digest=${encodeURIComponent(digest)}&dryRun=false`,
    );
    expect(await requests[1]?.text()).toBe(yaml);

    answer = () =>
      json(409, { error: { code: 'conflict', message: 'm', hint: { reason: 'importChanged' } } });
    expect(await rejection(a.importAlertRules(yaml, { dryRun: false, digest }))).toBeInstanceOf(
      ImportChangedError,
    );
    answer = () =>
      json(422, {
        error: { code: 'invalid', message: 'm', hint: { reason: 'import.refused' } },
        report: { ...report, committable: false },
      });
    const refused = await rejection(a.importAlertRules(yaml, { dryRun: false, digest }));
    expect(refused).toBeInstanceOf(ImportRefusedError);
    expect((refused as ImportRefusedError).report.committable).toBe(false);
    answer = () =>
      json(422, {
        error: {
          code: 'too_broad',
          message: 'm',
          hint: { reason: 'import.tooMany', count: 812, max: 500 },
        },
      });
    const many = await rejection(a.importAlertRules(yaml, { dryRun: true }));
    expect(many).toBeInstanceOf(ImportTooBroadError);
    expect(many).toMatchObject({ reason: 'import.tooMany', count: 812, max: 500 });
    answer = () =>
      json(413, {
        error: {
          code: 'invalid',
          message: 'm',
          hint: { reason: 'import.tooLarge', maxBytes: 16_777_216 },
        },
      });
    expect(await rejection(a.importAlertRules(yaml, { dryRun: true }))).toMatchObject({
      reason: 'import.tooLarge',
      count: 0,
      max: 16_777_216,
    });
    answer = () =>
      json(400, {
        error: {
          code: 'invalid',
          message: 'm',
          hint: { reason: 'import.yaml.syntax', document: 2, line: 17 },
        },
      });
    const syntax = await rejection(a.importAlertRules(yaml, { dryRun: true }));
    expect(syntax).toBeInstanceOf(ImportSyntaxError);
    expect(syntax).toMatchObject({ document: 2, line: 17 });
    answer = () => json(503, err('unavailable'));
    expect(await rejection(a.importAlertRules(yaml, { dryRun: true }))).toMatchObject({
      kind: 'unavailable',
    });
  });

  it('reads the contact points and their truncation', async () => {
    const item = {
      uid: 'ops',
      name: 'Ops webhook',
      isDefault: true,
      isFallback: false,
      isHeartbeat: false,
      version: 1,
      updatedAt: '2026-12-02T10:00:00Z',
      integrations: [],
    };
    const { api: a } = api(() => Promise.resolve(json(200, { items: [item], truncated: true })));
    expect(await a.listContactPoints()).toEqual({ items: [item], truncated: true });
  });
});

const DRAFT: PreviewDraft = {
  kind: 'threshold',
  queries: [{ ref: 'A', lang: 'logql', text: 'sum(count_over_time({app="x"}[1m]))' }],
  condition: { ref: 'A' },
  interval: '1m',
};

describe('rule preview decoder (#528 §3.6)', () => {
  it('posts the body and decodes a LogQL answer', async () => {
    const body = {
      planned: {
        language: 'logql',
        query: 'sum(count_over_time({app="x"}[1m]))',
        expanded: 'sum(count_over_time({app="x"}[1m]))',
        stepMs: 60000,
        bytes: 36,
      },
      window: { from: 1767225600000, to: 1767229200000 },
      start: 1767225600000,
      end: 1767229200000,
      step: 60000,
      frames: [
        {
          key: '00000000000000aa',
          labels: { app: 'x' },
          timestamps: [1767225600000, 1767225660000],
          values: [3, 'NaN'],
        },
      ],
      completeness: { truncated: false, warnings: [], infos: [] },
    };
    const { api: a, requests } = api(() => Promise.resolve(json(200, body)));
    const r = await a.previewAlertRule({ draft: DRAFT, from: 1767225600000, to: 1767229200000 });
    expect(await requests[0]?.json()).toEqual({
      draft: DRAFT,
      from: 1767225600000,
      to: 1767229200000,
    });
    expect(new URL(requests[0]?.url ?? '').pathname).toBe('/api/dash/v1/alerting/rules/preview');
    expect(r.planned).toEqual(body.planned);
    expect(r.window).toEqual({ from: 1767225600000, to: 1767229200000 });
    expect(r.stepMs).toBe(60000);
    expect(Array.from(r.series[0]?.values ?? [])).toEqual([3, NaN]);
  });

  it('refuses a planned member of another language', async () => {
    const { api: a } = api(() =>
      Promise.resolve(
        json(200, {
          planned: { language: 'sql', query: 'x', expanded: 'x', stepMs: 1, bytes: 1 },
          window: { from: 0, to: 1 },
          start: 0,
          end: 1,
          step: 1,
          frames: [],
          completeness: { truncated: false, warnings: [], infos: [] },
        }),
      ),
    );
    const e = await rejection(a.previewAlertRule({ draft: DRAFT, from: 0, to: 1 }));
    expect((e as ApiError).kind).toBe('badResponse');
  });

  it('maps a field error at its draft pointer', async () => {
    const { api: a } = api(() =>
      Promise.resolve(
        json(
          400,
          err('invalid', [{ pointer: '/draft/queries/0/text', message_key: 'query.no_window' }]),
        ),
      ),
    );
    const e = await rejection(a.previewAlertRule({ draft: DRAFT, from: 0, to: 1 }));
    expect((e as ApiError).kind).toBe('invalid');
    expect((e as ApiError).fields).toEqual([
      { pointer: '/draft/queries/0/text', messageKey: 'query.no_window' },
    ]);
  });
});
