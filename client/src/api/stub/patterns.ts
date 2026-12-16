/**
 * The stub's patterns route (#376 §4.6; T26-042): its own chunk, loaded with the first call. A
 * selector-only query answers the three patterns of R (one NEW spike, two steady `seen` patterns);
 * `templates` answer a status each (the GET and user templates `seen`, every other `new`); any
 * other query is the loaded source's `pipeline`.
 */
import type { Completeness, LogqlPlannedQuery } from '../../data/decode';
import type { PatternRow, PatternStatus, PatternsRequest, PatternsResult } from '../types';

/** One selector and nothing but white space around it (T26-042). */
const SELECTOR_ONLY = /^\s*\{(?:[^}"`]|"(?:[^"\\]|\\.)*"|`[^`]*`)*\}\s*$/;

const GET = 'GET <_> <_> <_>';
const USER = 'user=<_> logged in';
const SEEN: ReadonlySet<string> = new Set([GET, USER]);

const COMPLETE: Completeness = {
  truncated: false,
  warnings: [],
  infos: [],
  queryId: null,
  dataAgeMs: null,
  readCache: null,
  readCacheThroughMs: null,
};

const flat = (n: number): number[] => Array.from({ length: 60 }, () => n);

const ROWS: readonly PatternRow[] = [
  {
    template: 'timeout calling payments after <_>',
    total: 1832,
    // Silent until bin 22, then 48 a bin and 56 in the last.
    bins: Array.from({ length: 60 }, (_, i) => (i < 22 ? 0 : i < 59 ? 48 : 56)),
    status: 'new',
  },
  { template: GET, total: 900, bins: flat(15), status: 'seen' },
  { template: USER, total: 120, bins: flat(2), status: 'seen' },
];

/** The route's step (T26-042): `max(10 s, ⌈(to − from) / 60 / 10 s⌉ × 10 s)`. */
export function patternStepMs(fromMs: number, toMs: number): number {
  return Math.max(10_000, Math.ceil((toMs - fromMs) / 60 / 10_000) * 10_000);
}

export function stubPatterns(
  req: PatternsRequest,
  planned: LogqlPlannedQuery,
  stepMs: number,
): PatternsResult {
  const diff = {
    planned,
    baselineEmpty: false,
    truncated: false,
    completeness: COMPLETE,
    approximation: 'pattern_diff' as const,
  };
  if (req.templates !== undefined) {
    const statuses = req.templates.map((t): PatternStatus => (SEEN.has(t) ? 'seen' : 'new'));
    const unchecked = statuses.filter((s) => s === 'new').length;
    return {
      kind: 'statuses',
      statuses,
      ...diff,
      coverage: {
        listCap: 1000,
        verifyCap: 10,
        candidates: unchecked,
        verifiedNew: unchecked,
        verifiedSeen: 0,
        unverified: 0,
        saturated: false,
      },
    };
  }
  if (!SELECTOR_ONLY.test(planned.query)) return { kind: 'pipeline', planned };
  return {
    kind: 'patterns',
    stepMs,
    patterns: ROWS,
    ...diff,
    coverage: {
      listCap: 1000,
      verifyCap: 10,
      candidates: 1,
      verifiedNew: 1,
      verifiedSeen: 0,
      unverified: 0,
      saturated: false,
    },
  };
}
