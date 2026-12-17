import { describe, expect, it } from 'vitest';
import { exploreHashes } from '../../alerts/exploreAlerts';
import type { AlertRuleSpec } from '../../alerts/spec';
import { stubOverlays } from './overlays';
import { StubRules } from './rules';

const BASE: AlertRuleSpec = {
  title: 'r',
  ownerTeam: 'a',
  kind: 'threshold',
  queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
  condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
  interval: '1m',
  for: '5m',
  severity: 'SEV2',
};

const LINK = {
  board: 'b-1',
  panel: 'p-1',
  refs: ['A'],
  origin: true,
  source: { boardVersion: 1, queryHash: `sha256:${'0'.repeat(64)}` },
};

function store(): { rules: StubRules; uids: Record<string, string> } {
  let now = 1_000;
  const rules = new StubRules(
    () => (now += 1),
    () => 'Local user',
    () => ['demo'],
    (uid) =>
      uid === 'b-1'
        ? { status: 'live', version: 1, spec: { title: 'Checkout', panels: [], sections: [] } }
        : { status: 'missing' },
  );
  const uids: Record<string, string> = {};
  uids['s1'] = rules.create({ ...BASE, title: 's1', severity: 'SEV1', links: [LINK] }).uid;
  uids['s2'] = rules.create({
    ...BASE,
    title: 's2',
    ownerTeam: 'b',
    kind: 'absence',
    condition: { type: 'noData', ref: 'A', over: '5m' },
  }).uid;
  uids['s3'] = rules.create({ ...BASE, title: 's3' }).uid;
  return { rules, uids };
}

const titles = (p: { items: readonly { title: string }[] }): string[] =>
  p.items.map((i) => i.title).sort();

describe('stub rule list (#529)', () => {
  it('filters by team, folder, kind, severity and link, with facets over all but link', () => {
    const { rules } = store();
    const all = rules.list({});
    expect(titles(all)).toEqual(['s1', 's2', 's3']);
    // b-1 has no panel p-1: s1's link is unlinked (#674 §3.5).
    expect(all.facets).toEqual({ linked: 1, standalone: 2, unlinked: 1, drifted: 0 });
    expect(titles(rules.list({ team: 'a' }))).toEqual(['s1', 's3']);
    expect(titles(rules.list({ kind: ['absence'] }))).toEqual(['s2']);
    expect(titles(rules.list({ severity: ['SEV1'] }))).toEqual(['s1']);
    expect(titles(rules.list({ link: 'standalone', team: 'a' }))).toEqual(['s3']);
    expect(titles(rules.list({ folder: 'root' }))).toEqual(['s1', 's2', 's3']);
    const none = rules.list({ folder: 'x' });
    expect(none.items).toEqual([]);
    expect(none.facets).toEqual({ linked: 0, standalone: 0, unlinked: 0, drifted: 0 });
    const s1 = rules.list({ board: 'b-1' });
    expect(titles(s1)).toEqual(['s1']);
    expect(s1.items[0]?.ownerTeam).toBe('a');
    expect(s1.items[0]?.links).toEqual({
      count: 1,
      boards: 1,
      drifted: 0,
      unlinked: 1,
      reason: 'panelRemoved',
    });
  });

  it('pages the team, folder and board options', () => {
    const { rules } = store();
    const first = rules.options('team', '', null, 1);
    expect(first.items.map((o) => o.value)).toEqual(['a']);
    expect(first.next).not.toBeNull();
    const second = rules.options('team', '', first.next, 1);
    expect(second.items.map((o) => o.value)).toEqual(['b']);
    expect(second.next).toBeNull();
    expect(
      rules.options('folder', '', null).items.map((o) => ({ value: o.value, label: o.label })),
    ).toEqual([{ value: 'root', label: 'Root' }]);
    expect(rules.options('board', '', null).items).toEqual([
      { value: 'b-1', label: 'Checkout', detail: 'Root · b-1' },
    ]);
    expect(rules.options('team', 'B', null).items.map((o) => o.value)).toEqual(['b']);
  });
});

describe('stub Explore overlays (#647)', () => {
  it('a rule whose ref hashes as the query, by hash only, with no query text; else none', () => {
    const { rules } = store();
    const text = 'sum(rate(sentinel_total[5m]))';
    const onB = rules.create({
      ...BASE,
      title: 'on B',
      queries: [
        { ref: 'A', lang: 'promql', text: 'up' },
        { ref: 'B', lang: 'promql', text },
      ],
      condition: { type: 'threshold', ref: 'B', op: 'above', value: 1 },
    }).uid;
    const got = stubOverlays(rules.explore(exploreHashes('promql', text), 'demo'));
    expect(got.map((r) => r.uid)).toEqual([onB]);
    expect(got[0]?.panels).toEqual([{ panel: 'explore', refs: ['B'], link: { state: 'inSync' } }]);
    expect(JSON.stringify(got)).not.toContain('sentinel');
    // `up` is every rule's A (and the linked s1's too): each once, on A.
    const up = stubOverlays(rules.explore(exploreHashes('promql', 'up'), 'demo'));
    expect(up.map((r) => r.title).sort()).toEqual(['on B', 's1', 's2', 's3']);
    expect(up.every((r) => r.panels.length === 1 && r.panels[0]?.refs[0] === 'A')).toBe(true);
    expect(rules.explore(exploreHashes('promql', `${text} `), 'demo')).toEqual([]);
    expect(rules.explore(exploreHashes('logql', text), 'demo')).toEqual([]);
    expect(rules.explore(exploreHashes('promql', text), 'other')).toEqual([]);
  });
});
