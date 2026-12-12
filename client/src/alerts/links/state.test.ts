/**
 * The stub's twin of the server's link evaluation (#674 §3.3, T16 Table 4.17a; ALR-096 AC 4):
 * the first match wins, from a missing board to the hash comparison.
 */
import { describe, expect, it } from 'vitest';
import type { BoardSpec, PanelSpec } from '../../api/types';
import type { RuleLink } from '../spec';
import { queryHash, type HashQuery } from './hash';
import { evaluateLink, type BoardHead } from './state';

const grid = { x: 0, y: 0, w: 6, h: 8 };
const line = (id: string, queries: HashQuery[], vis: Record<string, unknown> = {}): PanelSpec =>
  ({ id, title: 'Rate', grid, queries, vis: { kind: 'line', ...vis } }) as unknown as PanelSpec;
const board = (panels: PanelSpec[], sections: BoardSpec['sections'] = []): BoardSpec => ({
  title: 'Checkout',
  panels,
  sections,
});
const live = (spec: BoardSpec, version = 43): BoardHead => ({ status: 'live', version, spec });

const A5: HashQuery = { ref: 'A', lang: 'promql', text: 'rate(x[5m])' };
const LINK: RuleLink = {
  board: 'b-1',
  panel: 'p-1',
  refs: ['A'],
  origin: true,
  source: { boardVersion: 42, queryHash: queryHash([A5], ['A']) },
};

describe('evaluateLink (#674 §3.3)', () => {
  it('the unlinked reasons, first match wins', () => {
    expect(evaluateLink({ status: 'missing' }, LINK, [A5])).toEqual({
      state: 'unlinked',
      reason: 'boardMissing',
    });
    expect(evaluateLink({ status: 'deleted', version: 44 }, LINK, [A5])).toEqual({
      state: 'unlinked',
      reason: 'boardDeleted',
    });
    expect(evaluateLink(live(board([line('p-2', [A5])])), LINK, [A5])).toEqual({
      state: 'unlinked',
      reason: 'panelRemoved',
    });
    // C = A / B with B gone from the panel: the closure fails.
    const linkC: RuleLink = { ...LINK, refs: ['C'] };
    const ruleC = [
      A5,
      { ref: 'B', lang: 'promql', text: 'up' },
      { ref: 'C', lang: 'expression', text: 'A / B' },
    ];
    expect(
      evaluateLink(
        live(board([line('p-1', [A5, { ref: 'C', lang: 'expression', text: 'A / B' }])])),
        linkC,
        ruleC,
      ),
    ).toEqual({ state: 'unlinked', reason: 'refRemoved' });
    // A widget has no queries.
    const widget = {
      id: 'p-1',
      title: 'Note',
      grid,
      vis: { kind: 'text' },
    } as unknown as PanelSpec;
    expect(evaluateLink(live(board([widget])), LINK, [A5])).toEqual({
      state: 'unlinked',
      reason: 'refRemoved',
    });
  });

  it('in sync, also in a collapsed section; legend and thresholds are not compared', () => {
    const h = queryHash([A5], ['A']);
    expect(evaluateLink(live(board([line('p-1', [A5])])), LINK, [A5])).toEqual({
      state: 'inSync',
      panelHash: h,
    });
    const collapsed = board(
      [],
      [{ id: 's-1', title: 'More', collapsed: true, panels: [line('p-1', [A5])] }],
    );
    expect(evaluateLink(live(collapsed), LINK, [A5]).state).toBe('inSync');
    const legend = line('p-1', [A5], {
      legendFormat: '{{job}}',
      thresholds: { direction: 'above', steps: [{ value: 1, state: 'watch' }] },
    });
    expect(evaluateLink(live(board([legend])), LINK, [A5]).state).toBe('inSync');
  });

  it('drifted panel, rule or both, with the panel hash', () => {
    const A1: HashQuery = { ref: 'A', lang: 'promql', text: 'rate(x[1m])' };
    const A10: HashQuery = { ref: 'A', lang: 'promql', text: 'rate(x[10m])' };
    expect(evaluateLink(live(board([line('p-1', [A1])])), LINK, [A5])).toEqual({
      state: 'drifted',
      drift: 'panel',
      panelHash: queryHash([A1], ['A']),
    });
    expect(evaluateLink(live(board([line('p-1', [A5])])), LINK, [A10])).toMatchObject({
      state: 'drifted',
      drift: 'rule',
    });
    expect(evaluateLink(live(board([line('p-1', [A1])])), LINK, [A10])).toMatchObject({
      state: 'drifted',
      drift: 'both',
    });
  });
});
