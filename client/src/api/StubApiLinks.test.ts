/**
 * The stub's link lifecycle (#674 §3.5; ALR-096, ALR-097, ALR-102): link states from the stub's
 * evaluation on every answer, the overlay's link and the list's facets, drift, and the conditional
 * re-sync with its refusals.
 */
import { describe, expect, it } from 'vitest';
import { draftFromSpec } from '../alerts/draft';
import { linkedSpec } from '../alerts/fromPanel';
import type { AlertRuleSpec } from '../alerts/spec';
import { panel } from '../test/boardTestKit';
import { StubApi } from './StubApi';
import { conflictReason, RuleConflictError, type BoardSpec } from './types';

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
