/**
 * The patterns answers of the #376 tests (plan §5, "R"): the stub's selector-only answer of three
 * patterns over a 1 h window, its wire body, and a scripted `queryPatterns` whose calls the test
 * settles.
 */
import { act } from '@testing-library/react';
import { vi } from 'vitest';
import type { PatternRow, PatternsRequest, PatternsResult } from '../api/types';
import { EMPTY_COMPLETENESS } from './histogramFixtures';

/** A's 60 bins: 0 up to bin 21, 48 in bins 22–58, then 56 (1 832 lines). */
export const A_BINS: readonly number[] = Array.from({ length: 60 }, (_, i) =>
  i < 22 ? 0 : i < 59 ? 48 : 56,
);

export const A_TEMPLATE = 'timeout calling payments after <_>';
export const GET_TEMPLATE = 'GET <_> <_> <_>';
export const USER_TEMPLATE = 'user=<_> logged in';

export const R_ROWS: readonly PatternRow[] = [
  { template: A_TEMPLATE, total: 1832, bins: A_BINS, status: 'new' },
  {
    template: GET_TEMPLATE,
    total: 900,
    bins: Array.from({ length: 60 }, () => 15),
    status: 'seen',
  },
  {
    template: USER_TEMPLATE,
    total: 120,
    bins: Array.from({ length: 60 }, () => 2),
    status: 'seen',
  },
];

export type PatternsList = Extract<PatternsResult, { kind: 'patterns' }>;

/** R: the selector-only answer of `{app="checkout"}` over 1 h (step 60 s). */
export function patternsR(o: Partial<PatternsList> = {}): PatternsList {
  return {
    kind: 'patterns',
    planned: {
      query: '{app="checkout"}',
      expanded: '{app="checkout"}',
      bytes: 16,
      stepMs: 60_000,
    },
    stepMs: 60_000,
    baselineEmpty: false,
    truncated: false,
    patterns: R_ROWS,
    completeness: EMPTY_COMPLETENESS,
    approximation: 'pattern_diff',
    coverage: {
      listCap: 1000,
      verifyCap: 10,
      candidates: 1,
      verifiedNew: 1,
      verifiedSeen: 0,
      unverified: 0,
      saturated: false,
    },
    ...o,
  };
}

/** R's wire body (`LogqlPatternsList`). */
export function patternsBody(): Record<string, unknown> {
  return {
    kind: 'patterns',
    planned: { query: '{app="checkout"}', expanded: '{app="checkout"}', bytes: 16, step_ms: 60000 },
    step_ms: 60000,
    baseline_empty: false,
    truncated: false,
    patterns: R_ROWS.map((p) => ({ ...p, bins: [...p.bins] })),
    completeness: {
      truncated: false,
      warnings: [],
      infos: [],
      approximation: 'pattern_diff',
      pattern_coverage: {
        list_cap: 1000,
        verify_cap: 10,
        candidates: 1,
        verified_new: 1,
        verified_seen: 0,
        unverified: 0,
        saturated: false,
      },
    },
  };
}

/** One recorded `queryPatterns` call. */
export interface PatternsCall {
  readonly tenant: string;
  readonly req: PatternsRequest;
  readonly signal: AbortSignal | undefined;
  resolve(r: PatternsResult): Promise<void>;
  reject(e: unknown): Promise<void>;
}

/** A `queryPatterns` whose every call returns a deferred the test settles. */
export function scriptedPatternsApi() {
  const calls: PatternsCall[] = [];
  const queryPatterns = vi.fn(
    (tenant: string, req: PatternsRequest, signal?: AbortSignal): Promise<PatternsResult> => {
      let res!: (r: PatternsResult) => void;
      let rej!: (e: unknown) => void;
      const promise = new Promise<PatternsResult>((a, b) => {
        res = a;
        rej = b;
      });
      const settled = (): Promise<void> =>
        act(async () => {
          await promise.then(
            () => undefined,
            () => undefined,
          );
          for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
        });
      calls.push({
        tenant,
        req,
        signal,
        resolve: (r) => {
          res(r);
          return settled();
        },
        reject: (e) => {
          rej(e);
          return settled();
        },
      });
      return promise;
    },
  );
  return { calls, queryPatterns };
}
