/**
 * A `queryPatterns` for the loaded source's status calls (#377 §5.3): each call is recorded with
 * the time it was sent (`Date.now()`, faked by the tests) and its request, and settles after
 * `delayMs` with what `answer` gives for its templates (an `Error` rejects; `null` never settles).
 */
import type { PatternsRequest, PatternsResult, PatternStatus } from '../api/types';
import { EMPTY_COMPLETENESS } from './histogramFixtures';

export interface StatusCall {
  readonly at: number;
  readonly req: PatternsRequest;
  readonly signal: AbortSignal | undefined;
}

export type Answer = (req: PatternsRequest) => PatternsResult | Error | null;

/** A `statuses` body of `s` for the query `{app="checkout"} |= "payments"`. */
export function statusesResult(
  s: readonly PatternStatus[],
  o: { baselineEmpty?: boolean } = {},
): PatternsResult {
  return {
    kind: 'statuses',
    planned: {
      query: '{app="checkout"} |= "payments"',
      expanded: '{app="checkout"} |= "payments"',
      bytes: 30,
      stepMs: 60_000,
    },
    baselineEmpty: o.baselineEmpty ?? false,
    truncated: false,
    statuses: s,
    completeness: EMPTY_COMPLETENESS,
    approximation: 'pattern_diff',
    coverage: null,
  };
}

/** Every template `seen`. */
export const allSeen: Answer = (req) => statusesResult((req.templates ?? []).map(() => 'seen'));

export function statusApi(answer: Answer = allSeen, delayMs = 100) {
  const calls: StatusCall[] = [];
  return {
    calls,
    answer,
    delayMs,
    queryPatterns(
      _tenant: string,
      req: PatternsRequest,
      signal?: AbortSignal,
    ): Promise<PatternsResult> {
      calls.push({ at: Date.now(), req, signal });
      return new Promise<PatternsResult>((resolve, reject) => {
        setTimeout(() => {
          const a = answer(req);
          if (a === null) return;
          if (a instanceof Error) reject(a);
          else resolve(a);
        }, delayMs);
      });
    },
  };
}
