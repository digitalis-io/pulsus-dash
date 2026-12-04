import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { ApiError, type PreviewDraft, type RulePreview } from '../api/types';
import { ApiContext } from '../app/providers';
import { C0 } from '../test/rangeFixtures';
import { emptyDraft, type RuleDraft } from './draft';
import { previewDraft, useRulePreviewRun } from './preview';

const WIN = { fromMs: Date.UTC(2026, 10, 19, 12), toMs: Date.UTC(2026, 10, 19, 13) };

function answer(tenant: string, value: number): RulePreview {
  return {
    startMs: WIN.fromMs,
    endMs: WIN.toMs,
    stepMs: 60_000,
    series: [
      {
        key: tenant === 'other' ? '00000000000000bb' : '00000000000000aa',
        labels: { tenant },
        timestamps: Float64Array.from([WIN.fromMs]),
        values: Float64Array.from([value]),
      },
    ],
    completeness: C0,
    window: { from: WIN.fromMs, to: WIN.toMs },
    planned: {
      language: 'promql',
      query: 'up',
      expanded: 'up',
      stepMs: 60_000,
      rateApplied: false,
      bytes: 2,
    },
  };
}

function setup() {
  const api = new StubApi();
  const pending: ((tenant: string) => void)[] = [];
  const spy = vi.spyOn(api, 'previewAlertRule').mockImplementation(
    (body: { draft: PreviewDraft }) =>
      new Promise<RulePreview>((resolve) => {
        const tenant = body.draft.tenant ?? 'demo';
        pending.push((t) => {
          if (t === tenant) resolve(answer(tenant, tenant === 'other' ? 2 : 1));
        });
      }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ApiContext.Provider value={api}>
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    </ApiContext.Provider>
  );
  return {
    api,
    spy,
    wrapper,
    release: (t: string) => {
      pending.forEach((f) => {
        f(t);
      });
    },
  };
}

const draft: RuleDraft = {
  ...emptyDraft('demo', 'demo', ''),
  queries: [{ ref: 'A', kind: 'query', text: 'up' }],
};

describe('preview hook (#528 §3.6, ALR-099)', () => {
  it('sends the run texts and nothing else', () => {
    const d = previewDraft(
      {
        ...draft,
        queries: [{ ref: 'A', kind: 'query', text: 'up + 1', rate: 'off' }],
        labels: [{ name: 'a', value: 'b', fixed: false }],
      },
      { A: 'up' },
    );
    expect(d).toEqual({
      kind: 'threshold',
      queries: [{ ref: 'A', lang: 'promql', text: 'up', rate: 'off' }],
      condition: { ref: 'A' },
      interval: '1m',
    });
  });

  it('keeps no placeholder across bindings', async () => {
    const { spy, wrapper, release } = setup();
    const body = previewDraft(draft);
    const h = renderHook(
      ({ binding }: { binding: string }) =>
        useRulePreviewRun(binding, binding === 'demo' ? body : { ...body, tenant: binding }, WIN),
      { wrapper, initialProps: { binding: 'demo' } },
    );
    release('demo');
    await waitFor(() => {
      expect(h.result.current.data?.series[0]?.labels).toEqual({ tenant: 'demo' });
    });
    h.rerender({ binding: 'other' });
    expect(h.result.current.data).toBeNull();
    release('other');
    await waitFor(() => {
      expect(h.result.current.data?.series[0]?.labels).toEqual({ tenant: 'other' });
    });
    expect(spy).toHaveBeenCalledTimes(2);
    const sent = spy.mock.calls[0]?.[0];
    expect(Object.keys(sent ?? {}).sort()).toEqual(['draft', 'from', 'to']);
  });

  it('reports a field error', async () => {
    const { api, wrapper } = setup();
    vi.spyOn(api, 'previewAlertRule').mockRejectedValue(
      new ApiError('invalid', 'invalid', {
        fields: [{ pointer: '/draft/queries/0/text', messageKey: 'query.no_window' }],
      }),
    );
    const h = renderHook(() => useRulePreviewRun('demo', previewDraft(draft), WIN), { wrapper });
    await waitFor(() => {
      expect(h.result.current.error).toBeInstanceOf(ApiError);
    });
    expect((h.result.current.error as ApiError).fields).toEqual([
      { pointer: '/draft/queries/0/text', messageKey: 'query.no_window' },
    ]);
  });
});
