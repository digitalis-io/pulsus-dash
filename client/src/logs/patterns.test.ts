// unit:log-patterns-view (#376 §5.1, file P): the sort orders (T26-048, AUD-010), the sparkline
// path (T26-046), the summary line (T26-049) and a row's text (T26-050).
import { describe, expect, it } from 'vitest';
import { patternsR, R_ROWS } from '../test/patternsFixture';
import {
  loadedSummaryText,
  otherText,
  rowText,
  sortPatterns,
  sparkPath,
  summaryText,
} from './patterns';

describe('unit:log-patterns-view (patterns.ts)', () => {
  it('sortPatterns: Care, Count and A–Z; Care sorts unverified as seen', () => {
    const A = { template: 'A', total: 10, status: 'new' as const };
    const B = { template: 'B', total: 900, status: 'seen' as const };
    const C = { template: 'C', total: 50, status: 'new' as const };
    const D = { template: 'D', total: 950, status: 'unverified' as const };
    const names = (rows: readonly { template: string }[]) => rows.map((r) => r.template);
    const rows = [A, B, C];
    expect(names(sortPatterns(rows, 'care'))).toEqual(['C', 'A', 'B']);
    expect(names(sortPatterns(rows, 'count'))).toEqual(['B', 'C', 'A']);
    expect(names(sortPatterns(rows, 'az'))).toEqual(['A', 'B', 'C']);
    expect(names(sortPatterns([...rows, D], 'care'))).toEqual(['C', 'A', 'D', 'B']);
    // A new array; the input keeps its order.
    expect(sortPatterns(rows, 'care')).not.toBe(rows);
    expect(names(rows)).toEqual(['A', 'B', 'C']);
  });

  it('sparkPath: through the bin centres, y = 15 − round(14 × c / cmax); null for all 0', () => {
    const p = sparkPath([0, 5, 10, ...Array.from({ length: 57 }, () => 0)]);
    expect(p).not.toBeNull();
    expect(p?.line.startsWith('M0.8 15L2.4 8L4 1L5.6 15')).toBe(true);
    expect(p?.line.endsWith('L95.2 15')).toBe(true);
    expect(p?.line.split('L')).toHaveLength(60);
    expect(p?.area).toBe(`${p?.line ?? ''}L95.2 16L0.8 16Z`);
    expect(sparkPath(Array.from({ length: 60 }, () => 0))).toBeNull();
  });

  it('summaryText: counts, new, the baseline, the cap and the unchecked', () => {
    const r = patternsR();
    expect(summaryText(r, '7d')).toBe('3 patterns · 1 new · baseline 7 days earlier');
    const cov = r.coverage;
    if (cov === null) throw new Error('R has coverage');
    expect(summaryText({ ...r, truncated: true, coverage: { ...cov, unverified: 2 } }, '7d')).toBe(
      '3 patterns · 1 new · baseline 7 days earlier · top 1,000 patterns · 2 not checked',
    );
    expect(summaryText(r, '1d')).toBe('3 patterns · 1 new · baseline 1 day earlier');
    expect(summaryText(r, 'prev')).toBe('3 patterns · 1 new · baseline the previous window');
    expect(summaryText({ ...r, baselineEmpty: true }, '7d')).toBe(
      'No lines in the baseline window; NEW is not shown',
    );
    expect(summaryText({ ...r, patterns: [] }, '7d')).toBe('No patterns in this time range');
    expect(summaryText({ ...r, patterns: R_ROWS.slice(0, 1) }, '7d')).toBe(
      '1 pattern · 1 new · baseline 7 days earlier',
    );
  });

  it('rowText: the badge part only when new, the count, the template', () => {
    const [a, get] = R_ROWS;
    if (a === undefined || get === undefined) throw new Error('R has three rows');
    expect(rowText(a)).toBe(
      'NEW, absent from the baseline. 1,832 lines. timeout calling payments after <_>',
    );
    expect(rowText(get)).toBe('900 lines. GET <_> <_> <_>');
  });

  it('loadedSummaryText: from n loaded lines, n not checked, Checking the baseline… last (#377)', () => {
    const v = {
      n: 7,
      k: 1,
      lines: 14,
      unverified: 0,
      baselineEmpty: false,
      checking: false,
      scanning: false,
    };
    const base = '7 patterns · 1 new · baseline 7 days earlier · from 14 loaded lines';
    expect(loadedSummaryText(v, '7d')).toBe(base);
    expect(loadedSummaryText({ ...v, checking: true }, '7d')).toBe(
      `${base} · Checking the baseline…`,
    );
    expect(loadedSummaryText({ ...v, unverified: 2, checking: true }, '7d')).toBe(
      `${base} · 2 not checked · Checking the baseline…`,
    );
    expect(loadedSummaryText({ ...v, n: 1, lines: 1 }, 'prev')).toBe(
      '1 pattern · 1 new · baseline the previous window · from 1 loaded line',
    );
    expect(loadedSummaryText({ ...v, n: 0, k: 0, lines: 0 }, '7d')).toBe(
      'No patterns in this time range',
    );
    expect(loadedSummaryText({ ...v, baselineEmpty: true }, '7d')).toBe(
      'No lines in the baseline window; NEW is not shown',
    );
    expect(loadedSummaryText({ ...v, lines: 1_000_000 }, '1d')).toBe(
      '7 patterns · 1 new · baseline 1 day earlier · from 1,000,000 loaded lines',
    );
  });

  it('otherText: lines in other patterns (#377)', () => {
    expect(otherText(1)).toBe('1 line in other patterns');
    expect(otherText(1234)).toBe('1,234 lines in other patterns');
  });
});
