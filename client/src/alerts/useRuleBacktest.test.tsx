/**
 * The shared backtest hook (#627 §3.3): the notice's order, the fetch gate, the drawer's read of a
 * condition the core cannot simulate (#673 as it was) and the default span (#814).
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import type { AlertRule } from '../api/types';
import { ApiContext } from '../app/providers';
import { createClock } from '../state/clock';
import { ClockContext } from '../state/useTimeContext';
import { T } from '../test/renderApp';
import { chunksOf } from './backtest';
import { draftFromSpec, type RuleDraft } from './draft';
import { previewDraft } from './preview';
import type { AlertRuleSpec } from './spec';
import { spanWindow, useRuleBacktest, type RuleBacktestInput } from './useRuleBacktest';

afterEach(() => {
  vi.restoreAllMocks();
});

const SPEC: AlertRuleSpec = {
  title: 'Checkout 5xx ratio',
  ownerTeam: 'payments',
  kind: 'threshold',
  queries: [
    { ref: 'A', lang: 'promql', text: 'sum(rate(http_requests_total{code=~"5.."}[5m]))' },
    { ref: 'B', lang: 'promql', text: 'sum(rate(http_requests_total[5m]))' },
    { ref: 'C', lang: 'expression', text: 'A / B' },
  ],
  condition: { type: 'threshold', ref: 'C', op: 'above', value: 0.02 },
  interval: '1m',
  for: '5m',
  severity: 'SEV2',
};

const MIN = 60_000;

function setup() {
  const api = new StubApi();
  const chunks = vi.spyOn(api, 'backtestChunk');
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ApiContext.Provider value={api}>
      <QueryClientProvider client={qc}>
        <ClockContext.Provider value={createClock(() => T)}>{children}</ClockContext.Provider>
      </QueryClientProvider>
    </ApiContext.Provider>
  );
  return { api, chunks, wrapper };
}

function input(draft: RuleDraft, o: Partial<RuleBacktestInput> = {}): RuleBacktestInput {
  return {
    draft,
    head: null,
    update: () => undefined,
    unit: undefined,
    fired: null,
    preview: previewDraft(draft),
    fetchUnsupported: false,
    ...o,
  };
}

/** A saved rule whose condition the core cannot simulate (anomaly). */
async function anomalyHead(api: StubApi): Promise<AlertRule> {
  const r = await api.createAlertRule(SPEC);
  return { ...r, spec: { ...r.spec, condition: { type: 'anomaly', ref: 'C' } } };
}

/** Lets the hook's queries start, if any would. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe('useRuleBacktest (#627 §3.3)', () => {
  it('hook: notice order and fetch gate', async () => {
    const draft = draftFromSpec(SPEC);
    const noTeam = { ...draft, ownerTeam: '' };
    const cases: [RuleBacktestInput, string][] = [
      [input(draft, { preview: null }), 'Run the queries to see the backtest'],
      [input(noTeam), 'Choose an owner team to run the backtest'],
      [input(noTeam, { preview: null }), 'Run the queries to see the backtest'],
    ];
    for (const [i, notice] of cases) {
      const s = setup();
      const { result, unmount } = renderHook(() => useRuleBacktest(i), { wrapper: s.wrapper });
      await settle();
      expect(result.current.notice).toBe(notice);
      expect(s.chunks).not.toHaveBeenCalled();
      unmount();
    }
    const s = setup();
    const head = await anomalyHead(s.api);
    const { result } = renderHook(
      () => useRuleBacktest(input(draftFromSpec(head.spec), { head })),
      { wrapper: s.wrapper },
    );
    await settle();
    expect(result.current.notice).toBe('No backtest for this condition yet');
    expect(result.current.unsupported).toBe(true);
    expect(s.chunks).not.toHaveBeenCalled();
  });

  it('hook: drawer keeps fetching unsupported', async () => {
    const s = setup();
    const head = await anomalyHead(s.api);
    const draft = draftFromSpec(head.spec);
    const { result } = renderHook(
      () =>
        useRuleBacktest(
          input(draft, {
            head,
            fired: { board: 'b-1' },
            fetchUnsupported: true,
          }),
        ),
      { wrapper: s.wrapper },
    );
    // The window's reads, then the one it is compared with (#814).
    const want = chunksOf(spanWindow('7d', T, MIN), MIN).length + 1;
    await waitFor(() => {
      expect(s.chunks).toHaveBeenCalledTimes(want);
    });
    expect(result.current.span).toBe('7d');
    expect(result.current.notice).toBe('No backtest for this condition yet');
    expect(result.current.edits).toEqual([]);
  });

  it('hook: default span', () => {
    const cases: [string, string, readonly string[]][] = [
      ['1m', '7d', []],
      ['30s', '7d', ['30d']],
      ['10s', '1d', ['7d', '30d']],
    ];
    for (const [interval, span, tooMany] of cases) {
      const s = setup();
      const draft = { ...draftFromSpec(SPEC), interval };
      const { result, unmount } = renderHook(() => useRuleBacktest(input(draft)), {
        wrapper: s.wrapper,
      });
      expect(result.current.span, interval).toBe(span);
      expect(result.current.tooMany, interval).toEqual(tooMany);
      unmount();
    }
  });
});
