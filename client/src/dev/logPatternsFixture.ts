/**
 * The patterns of the log harness page `log-patterns` (#376, T26 §10 `golden:log-stream`): eight
 * patterns over a 1 h window, two NEW (the payments timeout and a late cache spike), one
 * `unverified` (no badge), a 180-character template cut with an ellipsis and a flat, rare one; the
 * coverage has one candidate not checked, so the summary ends "· 1 not checked". Deterministic.
 */
import type { PatternRow, PatternsResult } from '../api/types';

const BINS = 60;
const flat = (n: number): number[] => Array.from({ length: BINS }, () => n);
/** `peak` at bin `at` and the bins around it falling off; 0 elsewhere. */
const burst = (at: number, peak: number, width: number): number[] =>
  Array.from({ length: BINS }, (_, i) => {
    const d = Math.abs(i - at);
    return d > width ? 0 : Math.round(peak * (1 - d / (width + 1)));
  });
const wave = (base: number, amp: number): number[] =>
  Array.from({ length: BINS }, (_, i) => Math.round(base + amp * Math.sin(i / 4)));
const sum = (bins: readonly number[]): number => bins.reduce((a, b) => a + b, 0);
const row = (template: string, bins: number[], status: PatternRow['status']): PatternRow => ({
  template,
  total: sum(bins),
  bins,
  status,
});

/** 180 characters. */
const LONG =
  'order <_> failed validation: shipping address line <_> exceeds the carrier limit for region <_> ' +
  'and the fallback carrier <_> rejected the parcel dimensions <_> x <_> cm, held back.';

const ROWS: readonly PatternRow[] = [
  row(
    'timeout calling payments after <_>',
    Array.from({ length: BINS }, (_, i) => (i < 22 ? 0 : i < 59 ? 48 : 56)),
    'new',
  ),
  row('cache miss for key <_> in region <_>', burst(56, 140, 3), 'new'),
  row('GET <_> <_> <_>', flat(15), 'seen'),
  row('retry <_> of <_> for job <_>', wave(6, 4), 'unverified'),
  row(LONG, wave(3, 2), 'seen'),
  row('user=<_> logged in', flat(2), 'seen'),
  row('worker <_> heartbeat ok', flat(1), 'seen'),
  row('shutdown requested by <_>', burst(9, 2, 0), 'seen'),
];

export function logPatternsFixture(): PatternsResult {
  return {
    kind: 'patterns',
    planned: { query: '{app="bench"}', expanded: '{app="bench"}', bytes: 13, stepMs: 60_000 },
    stepMs: 60_000,
    baselineEmpty: false,
    truncated: false,
    patterns: ROWS,
    completeness: {
      truncated: false,
      warnings: [],
      infos: [],
      queryId: null,
      dataAgeMs: null,
      readCache: null,
      readCacheThroughMs: null,
    },
    approximation: 'pattern_diff',
    coverage: {
      listCap: 1000,
      verifyCap: 10,
      candidates: 3,
      verifiedNew: 2,
      verifiedSeen: 0,
      unverified: 1,
      saturated: false,
    },
  };
}
