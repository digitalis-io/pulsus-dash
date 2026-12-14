import { describe, expect, it } from 'vitest';
import type { BacktestData } from './core/simulate';
import type { Figures } from './core/figures';
import { backtestFirings, previewRequest, type RuleMeta } from './notificationPreview';
import type { AlertRule, PreviewDraft } from '../api/types';

const data: BacktestData = {
  startMs: 0,
  stepMs: 10,
  n: 6,
  truncated: false,
  series: [0, 1, 2].map((i) => ({
    key: `k${i}`,
    labels: { instance: `s${i}` },
    values: new Float64Array(6),
    past: null,
  })),
};

const figures: Figures = {
  fired: 3,
  markers: [
    { series: 0, t: 10 },
    { series: 1, t: 30 },
    { series: 2, t: 50 },
  ],
  spans: [
    { series: 0, from: 10, to: 20 },
    { series: 1, from: 30, to: 40 },
    { series: 2, from: 50, to: 60 },
  ],
  matched: null,
  incidents: null,
  unmatchedFirings: 3,
  medianLeadMs: null,
  pagesPerMonth: null,
};

describe('backtestFirings (#709 §3.5, ALR-013)', () => {
  it('lists the firings newest first with their series labels, an open one without an end', () => {
    expect(backtestFirings(figures, data)).toEqual([
      { kind: 'backtest', labels: { instance: 's2' }, startMs: 50, endMs: null },
      { kind: 'backtest', labels: { instance: 's1' }, startMs: 30, endMs: 40 },
      { kind: 'backtest', labels: { instance: 's0' }, startMs: 10, endMs: 20 },
    ]);
  });
});

const head = { uid: 'checkout-5xx' } as AlertRule;
const draft: PreviewDraft = {
  kind: 'threshold',
  queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
  condition: { ref: 'A' },
  interval: '1m',
};
const meta: RuleMeta = {
  ownerTeam: 'payments-sre',
  title: 'checkout 5xx',
  severity: 'SEV2',
  labels: { team: 'payments' },
  annotations: { summary: 's' },
  notify: true,
};

describe('previewRequest (#709 §3.5, ALR-099)', () => {
  it('sends a dirty saved rule as its uid, draft and members for a backtested firing', () => {
    const req = previewRequest(
      head,
      true,
      draft,
      meta,
      { kind: 'backtest', labels: { instance: 'a' }, startMs: 5, endMs: null },
      null,
    );
    expect(req).toEqual({
      rule: {
        uid: 'checkout-5xx',
        draft,
        ownerTeam: 'payments-sre',
        title: 'checkout 5xx',
        severity: 'SEV2',
        labels: { team: 'payments' },
        annotations: { summary: 's' },
        notify: true,
      },
      firing: { backtest: { labels: { instance: 'a' }, startMs: 5 } },
    });
  });

  it('sends a past job with the saved uid alone: no draft, members or contact point', () => {
    const req = previewRequest(
      head,
      true,
      draft,
      meta,
      { kind: 'job', job: 'j-1', atMs: 1, contactPoint: 'p', integrationKind: 'slack' },
      'q',
    );
    expect(req).toEqual({ rule: { uid: 'checkout-5xx' }, firing: { job: 'j-1' } });
  });

  it('is null for a draft that does not build, or a job without a saved rule', () => {
    const f = { kind: 'backtest', labels: {}, startMs: 0, endMs: null } as const;
    expect(previewRequest(null, true, null, meta, f, null)).toBeNull();
    expect(
      previewRequest(
        null,
        true,
        draft,
        meta,
        { kind: 'job', job: 'j', atMs: 0, contactPoint: 'p', integrationKind: 'x' },
        null,
      ),
    ).toBeNull();
  });
});
