/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AlertRuleSpec } from '../alerts/spec';
import { queryHash } from '../alerts/links/hash';
import { StubApi } from './StubApi';
import { ApiError, RuleConflictError } from './types';

const SPEC = JSON.parse(
  readFileSync(
    join(process.cwd(), '..', 'wire', 'fixtures', 'alert-rule-spec', 'valid-standalone.json'),
    'utf8',
  ),
) as AlertRuleSpec;
const LINKED = JSON.parse(
  readFileSync(
    join(process.cwd(), '..', 'wire', 'fixtures', 'alert-rule-spec', 'valid-linked.json'),
    'utf8',
  ),
) as AlertRuleSpec;

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('the promise resolved');
}

describe('stub rule store (#528 §3.1)', () => {
  it('replays a create with the same Idempotency-Key (#629)', async () => {
    const api = new StubApi();
    const r1 = await api.createAlertRule(SPEC, 'k1');
    const again = await api.createAlertRule(SPEC, 'k1');
    expect(again.uid).toBe(r1.uid);
    expect(again.replayed).toBe(true);
    expect(r1.replayed).toBeUndefined();
    // After an edit and a delete the replay is still the first answer.
    await api.saveAlertRule(r1.uid, r1.etag, { ...SPEC, for: '10m' });
    await api.deleteAlertRule(r1.uid, '2');
    const late = await api.createAlertRule(SPEC, 'k1');
    expect([late.uid, late.version, late.etag, late.replayed]).toEqual([r1.uid, 1, '1', true]);
    const other = await rejection(api.createAlertRule({ ...SPEC, for: '10m' }, 'k1'));
    expect((other as ApiError).kind).toBe('conflict');
    expect((other as ApiError).detail.hint?.['reason']).toBe('idempotency_key_reused');
    const r2 = await api.createAlertRule(SPEC, 'k2');
    expect(r2.uid).not.toBe(r1.uid);
    const r3 = await api.createAlertRule(SPEC);
    expect(r3.uid).not.toBe(r2.uid);
    expect((await api.listAlertRules({})).items).toHaveLength(2);
  });

  it('detaches a link as the server does (#530 §4)', async () => {
    const api = new StubApi();
    const r = await api.createAlertRule(LINKED);
    const link = LINKED.links?.[0];
    if (link === undefined) throw new Error('the fixture has no link');
    const missing = await rejection(api.detachAlertRuleLink(r.uid, r.etag, link.board, 'nope'));
    expect((missing as ApiError).kind).toBe('notFound');
    const stale = await rejection(api.detachAlertRuleLink(r.uid, '9', link.board, link.panel));
    expect(stale).toBeInstanceOf(RuleConflictError);
    const out = await api.detachAlertRuleLink(r.uid, r.etag, link.board, link.panel);
    expect(out.kind).toBe('saved');
    if (out.kind !== 'saved') return;
    expect([out.rule.version, out.etag, out.rule.spec.links]).toEqual([2, '2', undefined]);
    expect((await api.getAlertRule(r.uid)).links.count).toBe(0);
  });

  it('creates, saves, conflicts and lists with facets', async () => {
    const api = new StubApi();
    const r1 = await api.createAlertRule(SPEC);
    expect([r1.uid, r1.version, r1.etag, r1.links.count]).toEqual(['r-1', 1, '1', 0]);
    expect(r1.updatedBy.name).toBe('Ada Admin');
    const same = await api.saveAlertRule('r-1', '1', SPEC);
    expect(same.changed).toBe(false);
    expect(same.rule.version).toBe(1);
    const v2 = await api.saveAlertRule('r-1', '1', { ...SPEC, for: '10m' });
    expect([v2.changed, v2.rule.version, v2.rule.etag]).toEqual([true, 2, '2']);
    const c = await rejection(api.saveAlertRule('r-1', '1', SPEC));
    expect(c).toBeInstanceOf(RuleConflictError);
    expect((c as RuleConflictError).current.version).toBe(2);
    await api.createAlertRule(LINKED);
    await api.createAlertRule({ ...SPEC, title: 'Another' });
    const page = await api.listAlertRules({});
    // The fixture's board is not the stub's: its link is unlinked (#674 §3.5).
    expect(page.facets).toEqual({ linked: 1, standalone: 2, unlinked: 1, drifted: 0 });
    expect(page.items.map((r) => r.uid)).toEqual(['r-3', 'r-2', 'r-1']);
    expect((await api.listAlertRules({ link: 'standalone' })).items.map((r) => r.uid)).toEqual([
      'r-3',
      'r-1',
    ]);
    expect((await api.listAlertRules({ q: 'another' })).items.map((r) => r.uid)).toEqual(['r-3']);
    const got = await api.getAlertRule('r-2');
    expect(got.linkStatus).toEqual([
      { board: 'checkout', panel: 'p-1', state: 'unlinked', reason: 'boardMissing' },
    ]);
    await api.deleteAlertRule('r-3', '1');
    expect(((await rejection(api.getAlertRule('r-3'))) as ApiError).kind).toBe('notFound');
  });

  it('checks the spec and the tenant', async () => {
    const api = new StubApi();
    const bad = await rejection(api.createAlertRule({ ...SPEC, interval: '10s' }));
    expect((bad as ApiError).kind).toBe('invalid');
    expect((bad as ApiError).fields).toEqual([
      { pointer: '/interval', messageKey: 'rule.interval.min' },
    ]);
    const tenant = await rejection(api.createAlertRule({ ...SPEC, tenant: 'nope' }));
    expect((tenant as ApiError).fields).toEqual([
      { pointer: '/tenant', messageKey: 'rule.tenant.unknown' },
    ]);
  });

  it('pages with a cursor', async () => {
    const api = new StubApi();
    for (let i = 0; i < 60; i++) await api.createAlertRule({ ...SPEC, title: `Rule ${String(i)}` });
    const p1 = await api.listAlertRules({});
    expect(p1.items).toHaveLength(50);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await api.listAlertRules({ cursor: p1.nextCursor ?? '' });
    expect(p2.items).toHaveLength(10);
    expect(p2.nextCursor).toBeNull();
  });

  it('serves one default contact point and previews', async () => {
    const api = new StubApi();
    const cps = await api.listContactPoints();
    expect(cps.truncated).toBe(false);
    expect(cps.items.filter((c) => c.isDefault).map((c) => c.name)).toEqual(['Ops webhook']);
    const p = await api.previewAlertRule({
      draft: {
        kind: 'threshold',
        queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
        condition: { ref: 'A' },
        interval: '1m',
      },
      from: Date.UTC(2026, 10, 19, 12),
      to: Date.UTC(2026, 10, 19, 13),
    });
    expect(p.stepMs).toBe(60_000);
    expect(p.planned.stepMs).toBe(60_000);
    expect(p.series.length).toBeGreaterThan(0);
  });
});

describe('stub board overlays (#526 §3.1)', () => {
  it('lists the rules linked to the board with their state; none before any rule', async () => {
    const api = new StubApi();
    const w = { fromMs: 0, toMs: 3_600_000 };
    expect((await api.getBoardAlertOverlays('checkout', w)).rules).toEqual([]);
    // A board whose p-1 shows the fixture's queries, the link made from it (#674 §3.5).
    const link = LINKED.links?.[0];
    if (link === undefined) throw new Error('the fixture has no link');
    const board = await api.createBoard('demo', {
      title: 'Checkout',
      panels: [
        {
          id: 'p-1',
          title: 'Ratio',
          grid: { x: 0, y: 0, w: 6, h: 8 },
          queries: LINKED.queries.map((q) => ({
            ref: q.ref as 'A',
            lang: q.lang as 'promql',
            text: q.text,
          })),
          vis: { kind: 'line' },
        },
      ],
      sections: [],
    });
    await api.createAlertRule(SPEC);
    const linked = await api.createAlertRule({
      ...LINKED,
      links: [
        {
          ...link,
          board: board.uid,
          source: { boardVersion: 1, queryHash: queryHash(LINKED.queries, link.refs) },
        },
      ],
    });
    api.setStubRuleState(linked.uid, { state: 'firing', counts: { firing: 2 } });
    const got = await api.getBoardAlertOverlays(board.uid, w);
    expect(got.rules.map((r) => [r.uid, r.state, r.counts.firing, r.counts.total])).toEqual([
      [linked.uid, 'firing', 2, 2],
    ]);
    expect(got.rules[0]?.panels).toEqual([
      { panel: 'p-1', refs: link.refs, link: { state: 'inSync' } },
    ]);
    expect((await api.getBoardAlertOverlays('other', w)).rules).toEqual([]);
  });
});
