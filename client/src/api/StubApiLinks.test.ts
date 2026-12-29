/**
 * The stub's link lifecycle (#674 §3.5; ALR-096, ALR-097, ALR-102): link states from the stub's
 * evaluation on every answer, the overlay's link and the list's facets, drift, and the conditional
 * re-sync with its refusals.
 */
import { describe, expect, it } from 'vitest';
import { draftFromSpec, emptyDraft } from '../alerts/draft';
import { draftFromPanel, linkedSpec } from '../alerts/fromPanel';
import type { AlertRuleSpec } from '../alerts/spec';
import { panel } from '../test/boardTestKit';
import { StubApi } from './StubApi';
import { conflictReason, RuleConflictError, type BoardSpec, type DataPanelSpec } from './types';

const W = { fromMs: 0, toMs: 3_600_000 };

const boardSpec = (text: string | null): BoardSpec => ({
  title: 'Checkout',
  panels: text === null ? [panel('p-2', 'Other', 'up')] : [panel('p-1', 'Rate', text, 'line')],
  sections: [],
});

const BASE: AlertRuleSpec = {
  title: 'rate high',
  ownerTeam: 'payments',
  kind: 'threshold',
  queries: [{ ref: 'A', lang: 'promql', text: 'rate(x[5m])' }],
  condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
  interval: '1m',
  for: '5m',
  severity: 'SEV2',
};

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('the promise resolved');
}

describe('stub link lifecycle (#674 §3.5)', () => {
  it('evaluates, drifts, refuses a moved board, re-syncs and unlinks', async () => {
    const api = new StubApi();
    const b = await api.createBoard('demo', boardSpec('rate(x[5m])'));
    const p1 = b.spec.panels[0];
    if (p1 === undefined || p1.vis.kind !== 'line') throw new Error('no panel');
    const spec = linkedSpec(draftFromSpec(BASE), {
      board: { uid: b.uid, title: b.title, version: b.version },
      panel: panel('p-1', 'Rate', 'rate(x[5m])', 'line'),
      stepMs: 15_000,
      vars: new Map(),
      filters: [],
    });
    const r = await api.createAlertRule(spec);
    expect(r.linkStatus[0]).toMatchObject({ state: 'inSync', boardTitle: 'Checkout' });

    // The panel's query changes: drifted panel.
    const v2 = await api.saveBoard('demo', b.uid, b.etag, boardSpec('rate(x[1m])'));
    const overlay = await api.getBoardAlertOverlays(b.uid, W);
    expect(overlay.rules[0]?.panels[0]?.link).toEqual({ state: 'drifted', drift: 'panel' });
    const page = await api.listAlertRules({});
    expect(page.facets.drifted).toBe(1);
    expect(page.items[0]?.links.drifted).toBe(1);
    expect((await api.listAlertRules({ link: 'drifted' })).items).toHaveLength(1);
    const d = await api.getAlertRuleLinkDrift(r.uid, b.uid, 'p-1');
    expect(d.etag).toBe('1');
    expect(d.boardVersion).toBe(v2.board.version);
    expect(d.refs).toEqual([
      {
        ref: 'A',
        rule: { lang: 'promql', text: 'rate(x[5m])' },
        panel: { lang: 'promql', text: 'rate(x[1m])' },
        same: false,
      },
    ]);
    const expect1 = { boardVersion: d.boardVersion ?? 0, panelHash: d.panelHash ?? '' };

    // The board moves again: the old expect is refused, nothing saved.
    const v3 = await api.saveBoard('demo', b.uid, v2.board.etag, boardSpec('rate(x[2m])'));
    const moved = await rejection(api.resyncAlertRuleLink(r.uid, '1', b.uid, 'p-1', expect1));
    expect(conflictReason(moved)).toBe('panelChanged');
    const stale = await rejection(api.resyncAlertRuleLink(r.uid, '9', b.uid, 'p-1', expect1));
    expect(stale).toBeInstanceOf(RuleConflictError);
    expect((await api.getAlertRule(r.uid)).version).toBe(1);

    // The current expect re-syncs as version 2, in sync.
    const d3 = await api.getAlertRuleLinkDrift(r.uid, b.uid, 'p-1');
    const out = await api.resyncAlertRuleLink(r.uid, d3.etag, b.uid, 'p-1', {
      boardVersion: d3.boardVersion ?? 0,
      panelHash: d3.panelHash ?? '',
    });
    expect(out.changed).toBe(true);
    expect(out.rule.version).toBe(2);
    expect(out.rule.spec.queries[0]?.text).toBe('rate(x[2m])');
    expect(out.rule.spec.links?.[0]?.source.boardVersion).toBe(v3.board.version);
    expect(out.rule.linkStatus[0]?.state).toBe('inSync');

    // The panel leaves the board: no overlay, panelRemoved.
    const v4 = await api.saveBoard('demo', b.uid, v3.board.etag, boardSpec(null));
    expect((await api.getBoardAlertOverlays(b.uid, W)).rules).toEqual([]);
    expect((await api.getAlertRule(r.uid)).linkStatus[0]).toMatchObject({
      state: 'unlinked',
      reason: 'panelRemoved',
    });
    const list = await api.listAlertRules({ link: 'unlinked' });
    expect(list.items[0]?.links).toMatchObject({ unlinked: 1, reason: 'panelRemoved' });
    expect(list.facets.unlinked).toBe(1);

    // The earlier spec back: in sync again.
    const v5 = await api.saveBoard('demo', b.uid, v4.board.etag, boardSpec('rate(x[2m])'));
    expect((await api.getAlertRule(r.uid)).linkStatus[0]?.state).toBe('inSync');

    // A copy of the board carries no rule.
    const copy = await api.createBoard('demo', boardSpec('rate(x[2m])'));
    expect((await api.getBoardAlertOverlays(copy.uid, W)).rules).toEqual([]);

    // The board deleted.
    await api.deleteBoard('demo', b.uid, v5.board.etag);
    expect((await api.getAlertRule(r.uid)).linkStatus[0]).toMatchObject({
      state: 'unlinked',
      reason: 'boardDeleted',
    });
  });
});

describe('stub paused create, pause and resume, and the pin route (#627 §3.2)', () => {
  it('creates paused with the key bound to the flag; pause and resume move the ETag only', async () => {
    const api = new StubApi();
    const r = await api.createAlertRule(BASE, 'k-1', { paused: true });
    expect(r).toMatchObject({ paused: true, version: 1, etag: '1' });
    expect((await api.createAlertRule(BASE, 'k-1', { paused: true })).replayed).toBe(true);
    const reused = await rejection(api.createAlertRule(BASE, 'k-1'));
    expect(reused).toMatchObject({ kind: 'conflict' });
    const list = await api.listAlertRules({});
    expect(list.items[0]).toMatchObject({ paused: true, state: 'paused' });
    const resumed = await api.resumeAlertRule(r.uid, '1');
    expect(resumed).toMatchObject({
      changed: true,
      rule: { paused: false, version: 1, etag: '2' },
    });
    expect((await api.resumeAlertRule(r.uid, '2')).changed).toBe(false);
    expect(await rejection(api.pauseAlertRule(r.uid, '1'))).toBeInstanceOf(RuleConflictError);
    const saved = await api.saveAlertRule(r.uid, '2', { ...BASE, severity: 'SEV1' });
    expect(saved.rule).toMatchObject({ version: 2, etag: '3', paused: false });
  });

  it('pins to a chart, to a new chart, and refuses in the route’s order', async () => {
    const api = new StubApi();
    const b = await api.createBoard('demo', boardSpec('rate(x[5m])'));
    const r = await api.createAlertRule(BASE);
    const existing = await api.pinAlertRuleLink(r.uid, '1', {
      board: b.uid,
      panel: 'p-1',
      refs: ['A'],
    });
    expect(existing.rule.version).toBe(2);
    expect(existing.rule.linkStatus[0]).toMatchObject({ panel: 'p-1', state: 'inSync' });
    const dup = await rejection(
      api.pinAlertRuleLink(r.uid, '2', { board: b.uid, panel: 'p-1', refs: ['A'] }),
    );
    expect(dup).toMatchObject({ fields: [{ messageKey: 'rule.pin.duplicate' }] });
    const fresh = await api.pinAlertRuleLink(r.uid, '2', { board: b.uid, newPanel: true });
    const board = await api.getBoard('demo', b.uid);
    expect(board.version).toBe(b.version + 1);
    const added = board.spec.panels.find((x) => /^al-[a-z0-9]{8}$/.test(x.id));
    expect(added).toMatchObject({
      title: BASE.title,
      vis: { kind: 'line' },
      query: { lang: 'promql', text: 'rate(x[5m])' },
      grid: { x: 0, y: 8, w: 12, h: 8 },
    });
    expect(fresh.rule.linkStatus[1]).toMatchObject({ panel: added?.id, state: 'inSync' });
    expect(fresh.rule.spec.links?.[1]?.source.boardVersion).toBe(board.version);
    const gone = await rejection(
      api.pinAlertRuleLink(r.uid, '3', { board: 'nope', panel: 'p-1', refs: ['A'] }),
    );
    expect(gone).toMatchObject({ fields: [{ messageKey: 'rule.pin.board.unknown' }] });
    const logs = await api.createAlertRule({
      ...BASE,
      queries: [{ ref: 'B', lang: 'logql', text: '{app="x"}' }],
      condition: { type: 'threshold', ref: 'B', op: 'above', value: 1 },
    });
    const lang = await rejection(
      api.pinAlertRuleLink(logs.uid, '1', { board: b.uid, panel: 'p-1', refs: ['B'] }),
    );
    expect(lang).toMatchObject({ fields: [{ messageKey: 'rule.pin.lang.mismatch' }] });
    const ref = await rejection(
      api.pinAlertRuleLink(logs.uid, '1', { board: b.uid, newPanel: true }),
    );
    expect(ref).toMatchObject({ fields: [{ messageKey: 'rule.pin.newPanel.ref' }] });
  });
});

describe('a data interval between a rule and its panel (ADR-0092)', () => {
  const ratio = (interval: string | null): BoardSpec => {
    const { id, title, grid, vis } = panel('p-1', 'Rate', '', 'line');
    const A = { ref: 'A', lang: 'promql', text: 'rate(x[5m])' } as const;
    const B = { ref: 'B', lang: 'promql', text: 'rate(y[$__rate_interval])' } as const;
    const C = { ref: 'C', lang: 'expression' } as const;
    return {
      title: 'Checkout',
      sections: [],
      panels: [
        {
          id,
          title,
          grid,
          vis,
          queries:
            interval === null
              ? [A, { ...C, text: 'A * 2' }]
              : [A, { ...B, dataInterval: interval }, { ...C, text: 'A / B' }],
        },
      ],
    };
  };
  async function resynced(interval: string, vars?: AlertRuleSpec['vars']) {
    const api = new StubApi();
    const b = await api.createBoard('demo', ratio(null));
    const p1 = b.spec.panels[0];
    if (p1 === undefined) throw new Error('no panel');
    const src = {
      board: { uid: b.uid, title: b.title, version: b.version },
      panel: p1 as DataPanelSpec,
      stepMs: 15_000,
      vars: new Map(),
      states: new Map(),
      filters: [],
    };
    const made = linkedSpec(
      draftFromPanel(emptyDraft('demo', 'demo', 'payments'), src, {
        window: { fromMs: 0, toMs: 1 },
        threshold: 1,
      }),
      src,
    );
    const r = await api.createAlertRule({ ...made, ...(vars === undefined ? {} : { vars }) });
    await api.saveBoard('demo', b.uid, b.etag, ratio(interval));
    const d = await api.getAlertRuleLinkDrift(r.uid, b.uid, 'p-1');
    const go = api.resyncAlertRuleLink(r.uid, d.etag, b.uid, 'p-1', {
      boardVersion: d.boardVersion ?? 0,
      panelHash: d.panelHash ?? '',
    });
    return { side: d.refs.find((x) => x.ref === 'B')?.panel, go };
  }

  it('a re-sync carries it, resolved with the rule’s variables, or is refused', async () => {
    const fixed = await resynced('1m');
    expect(fixed.side).toMatchObject({ dataInterval: '1m', scrapeMs: 60_000 });
    expect((await fixed.go).rule.spec.queries.map((q) => [q.ref, q.scrapeMs])).toEqual([
      ['A', undefined],
      ['C', undefined],
      ['B', 60_000],
    ]);
    const bound = await resynced('$res', { res: ['5m'] });
    expect((await bound.go).rule.spec.queries.at(-1)?.scrapeMs).toBe(300_000);
    const open = await resynced('$res');
    expect(open.side).toEqual({
      lang: 'promql',
      text: 'rate(y[$__rate_interval])',
      dataInterval: '$res',
    });
    expect(await rejection(open.go)).toMatchObject({
      fields: [{ pointer: '/queries/2/scrapeMs', messageKey: 'rule.resync.interval.unbound' }],
    });
  });

  it('a re-sync of a rule on every value: refused only where the board’s All is its listed values (#888)', async () => {
    const go = async (more: object, text: string) => {
      const api = new StubApi();
      const spec = ratio(null);
      const variables = [
        {
          name: 'pod',
          label: 'Pod',
          kind: 'custom' as const,
          values: ['a'],
          multi: true,
          includeAll: true,
          sort: 'none' as const,
          ...more,
        },
      ];
      const b = await api.createBoard('demo', { ...spec, variables });
      const r = await api.createAlertRule({
        ...BASE,
        queries: [{ ref: 'A', lang: 'promql', text: 'rate(x{pod=~"$pod"}[5m])' }],
        condition: { ...BASE.condition, ref: 'A' },
        vars: { pod: [] },
        varAll: { pod: '.+' },
      });
      const pinned = await api.pinAlertRuleLink(r.uid, '1', {
        board: b.uid,
        panel: 'p-1',
        refs: ['A'],
      });
      const p1 = spec.panels[0] as DataPanelSpec;
      const queries = (p1.queries ?? []).map((q) => (q.ref === 'A' ? { ...q, text } : q));
      const panels = [{ ...p1, queries }];
      await api.saveBoard('demo', b.uid, b.etag, { ...spec, variables, panels });
      const d = await api.getAlertRuleLinkDrift(r.uid, b.uid, 'p-1');
      return {
        listed: d.listedVars,
        every: d.everyVars,
        out: api.resyncAlertRuleLink(r.uid, pinned.rule.etag, b.uid, 'p-1', {
          boardVersion: d.boardVersion ?? 0,
          panelHash: d.panelHash ?? '',
        }),
      };
    };
    const no = await go({ allMode: 'listed' }, 'rate(x{pod!~"$pod"}[5m])');
    expect(no.listed).toEqual(['pod']);
    expect(await rejection(no.out)).toMatchObject({
      fields: [{ pointer: '/queries/0/text', messageKey: 'rule.resync.var.every' }],
    });
    const yes = await go({ allValue: '.+' }, 'rate(x{pod=~"$pod:.*"}[1m])');
    expect(yes).toMatchObject({ listed: undefined, every: ['pod'] });
    expect((await yes.out).changed).toBe(true);
    // Another pattern than the rule's (#883).
    const other = await go({ allValue: 'a.*' }, 'rate(x{pod!~"$pod"}[5m])');
    expect(other.every).toBeUndefined();
    expect(await rejection(other.out)).toMatchObject({
      fields: [{ pointer: '/queries/0/text', messageKey: 'rule.resync.var.every' }],
    });
  });

  it('a re-sync raises an expression’s interval to its inputs’, never lowers it', async () => {
    const after = async (own: number) => {
      const api = new StubApi();
      const b = await api.createBoard('demo', ratio(null));
      const queries = [
        { ref: 'A', lang: 'promql', text: 'rate(x[5m])', scrapeMs: 60_000 },
        { ref: 'C', lang: 'expression', text: 'A * 2', scrapeMs: own },
      ] as const;
      const r = await api.createAlertRule({
        ...BASE,
        queries,
        condition: { ...BASE.condition, ref: 'C' },
      });
      const pinned = await api.pinAlertRuleLink(r.uid, '1', {
        board: b.uid,
        panel: 'p-1',
        refs: ['C'],
      });
      await api.saveBoard('demo', b.uid, b.etag, ratio('5m'));
      const d = await api.getAlertRuleLinkDrift(r.uid, b.uid, 'p-1');
      const out = await api.resyncAlertRuleLink(r.uid, pinned.rule.etag, b.uid, 'p-1', {
        boardVersion: d.boardVersion ?? 0,
        panelHash: d.panelHash ?? '',
      });
      return [
        d.refs.find((x) => x.ref === 'C')?.panel?.scrapeMs,
        out.rule.spec.queries.find((q) => q.ref === 'C')?.scrapeMs,
      ];
    };
    expect(await after(60_000)).toEqual([300_000, 300_000]);
    expect(await after(600_000)).toEqual([undefined, 600_000]);
  });

  it('a new chart of a rule has the intervals of its queries', async () => {
    const api = new StubApi();
    const b = await api.createBoard('demo', ratio(null));
    const A = { ref: 'A', lang: 'promql', text: 'rate(x[5m])', scrapeMs: 90_500 } as const;
    const added = async (spec: AlertRuleSpec) => {
      const r = await api.createAlertRule(spec);
      await api.pinAlertRuleLink(r.uid, '1', { board: b.uid, newPanel: true });
      return (await api.getBoard('demo', b.uid)).spec.panels.at(-1) as DataPanelSpec;
    };
    expect((await added({ ...BASE, queries: [A] })).query?.dataInterval).toBe('91s');
    const both = await added({
      ...BASE,
      queries: [
        { ...A, scrapeMs: 3_600_000 },
        { ref: 'C', lang: 'expression', text: 'A * 2', scrapeMs: 60_000 },
      ],
      condition: { ...BASE.condition, ref: 'C' },
    });
    expect(both.queries?.map((q) => q.dataInterval)).toEqual(['1h', undefined]);
  });
});
