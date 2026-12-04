import { describe, expect, it } from 'vitest';
import type { Board, DataPanelSpec } from '../../api/types';
import type { AlertRuleSpec } from '../spec';
import { queryHash } from './hash';
import { applyIntent, pinCandidate } from './pin';

const A = 'sum(rate(http_requests_total{code=~"5.."}[5m]))';
const B = 'sum(rate(http_requests_total[5m]))';

const spec: AlertRuleSpec = {
  title: 'Checkout 5xx ratio',
  ownerTeam: 'payments',
  kind: 'threshold',
  queries: [
    { ref: 'A', lang: 'promql', text: A },
    { ref: 'B', lang: 'promql', text: B },
    { ref: 'C', lang: 'expression', text: 'A / B' },
  ],
  condition: { type: 'threshold', ref: 'C', op: 'above', value: 0.02 },
  interval: '1m',
  for: '5m',
  severity: 'SEV2',
};

const grid = { x: 0, y: 0, w: 6, h: 8 };
const same: DataPanelSpec = {
  id: 'p-1',
  title: 'Error ratio',
  grid,
  queries: [
    { ref: 'A', lang: 'promql', text: A },
    { ref: 'B', lang: 'promql', text: B },
    { ref: 'C', lang: 'expression', text: 'A / B' },
  ],
  vis: { kind: 'line' },
};
const aOnly: DataPanelSpec = {
  id: 'p-2',
  title: 'Errors',
  grid,
  query: { lang: 'promql', text: A },
  vis: { kind: 'line' },
};
const logs: DataPanelSpec = {
  id: 'p-3',
  title: 'Log lines',
  grid,
  query: { lang: 'logql', text: '{app="checkout"}' },
  vis: { kind: 'logs' },
};
const other: DataPanelSpec = {
  ...same,
  id: 'p-4',
  title: 'p99 latency',
  queries: [
    { ref: 'A', lang: 'promql', text: 'histogram_quantile(0.99, x)' },
    { ref: 'B', lang: 'promql', text: B },
    { ref: 'C', lang: 'expression', text: 'A / B' },
  ],
};

const board: Board = {
  uid: 'checkout',
  title: 'Checkout overview',
  version: 7,
  updatedAt: '2026-12-01T10:00:00Z',
  updatedBy: 'Local user',
  etag: '7',
  spec: { title: 'Checkout overview', panels: [same, aOnly, logs, other], sections: [] },
};

describe('pin candidates (#528 §3.4, ALR-101)', () => {
  it('reads each panel', () => {
    const hash = queryHash(spec.queries, ['C']);
    expect(pinCandidate(spec, board, same)).toEqual({
      ok: true,
      panel: 'p-1',
      title: 'Error ratio',
      same: true,
      source: { boardVersion: 7, queryHash: hash },
    });
    const o = pinCandidate(spec, board, other);
    expect(o.ok && !o.same).toBe(true);
    expect(pinCandidate(spec, board, aOnly)).toMatchObject({ ok: false, reason: 'missingRef' });
    expect(pinCandidate(spec, board, logs)).toMatchObject({ ok: false, reason: 'otherLanguage' });
  });

  it('pins, refuses a second pin and detaches', () => {
    const pinned = applyIntent(spec, { kind: 'pin', board: 'checkout', panel: 'p-1' }, board);
    if (!pinned.ok) throw new Error(pinned.reason);
    expect(pinned.spec.links).toEqual([
      {
        board: 'checkout',
        panel: 'p-1',
        refs: ['C'],
        origin: false,
        source: { boardVersion: 7, queryHash: queryHash(same.queries ?? [], ['C']) },
      },
    ]);
    // Only links change.
    expect({ ...pinned.spec, links: undefined }).toEqual({ ...spec, links: undefined });
    expect(pinCandidate(pinned.spec, board, same)).toMatchObject({
      ok: false,
      reason: 'alreadyPinned',
    });
    expect(
      applyIntent(pinned.spec, { kind: 'pin', board: 'checkout', panel: 'p-1' }, board),
    ).toEqual({
      ok: false,
      reason: 'done',
    });
    const detached = applyIntent(
      pinned.spec,
      { kind: 'detach', board: 'checkout', panel: 'p-1' },
      null,
    );
    expect(detached.ok && detached.spec).toEqual(spec);
    expect(applyIntent(spec, { kind: 'detach', board: 'checkout', panel: 'p-1' }, null)).toEqual({
      ok: false,
      reason: 'done',
    });
    const all = applyIntent(pinned.spec, { kind: 'detachAll' }, null);
    expect(all.ok && 'links' in all.spec).toBe(false);
    expect(applyIntent(spec, { kind: 'pin', board: 'checkout', panel: 'p-3' }, board)).toEqual({
      ok: false,
      reason: 'otherLanguage',
    });
    // A chart removed from the board after it was chosen (review r1 #8).
    expect(applyIntent(spec, { kind: 'pin', board: 'checkout', panel: 'p-9' }, board)).toEqual({
      ok: false,
      reason: 'panelGone',
    });
  });

  it('refuses a ninth link', () => {
    const links = Array.from({ length: 8 }, (_, i) => ({
      board: `b-${String(i)}`,
      panel: 'p-1',
      refs: ['C'],
      origin: false,
      source: { boardVersion: 1, queryHash: queryHash(spec.queries, ['C']) },
    }));
    expect(
      applyIntent({ ...spec, links }, { kind: 'pin', board: 'checkout', panel: 'p-1' }, board),
    ).toEqual({
      ok: false,
      reason: 'tooMany',
    });
  });
});
