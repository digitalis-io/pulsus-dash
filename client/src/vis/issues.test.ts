import { describe, expect, it } from 'vitest';
import { instant } from '../dev/categorySynth';
import type { State } from '../data/frames';
import { DEFAULT_TABLE_OPTIONS, tableModel } from './table/model';
import { firstIssue, issueCounts, issueParts, issueText, tableIssues, worstIssue } from './issues';
import type { Thresholds } from './thresholds';

const TH: Thresholds = {
  direction: 'above',
  steps: [
    { value: 50, state: 'watch', label: '' },
    { value: 80, state: 'degraded', label: '' },
    { value: 90, state: 'failing', label: '' },
  ],
};

describe('unit:issue-chip (counts)', () => {
  it('counts every non-OK state, worst first, zeros left out', () => {
    const states: (State | null)[] = [
      'failing',
      'ok',
      'watch',
      'failing',
      'unknown',
      'watch',
      'failing',
    ];
    const c = issueCounts(states);
    expect(c).toEqual({ failing: 3, degraded: 0, watch: 2 });
    expect(issueParts(c).map((p) => [p.state, p.glyph, p.n])).toEqual([
      ['failing', '■', 3],
      ['watch', '◐', 2],
    ]);
    expect(issueText(c)).toBe('■ 3 failing · ◐ 2 watch');
    expect(worstIssue(c)).toBe('failing');
    expect(issueText({ failing: 3, degraded: 1, watch: 2 })).toBe(
      '■ 3 failing · ◉ 1 degraded · ◐ 2 watch',
    );
  });

  it('no thresholds: no counts; all OK: zero counts and no text', () => {
    expect(issueCounts([null, null])).toBeNull();
    expect(issueCounts([])).toBeNull();
    const ok = issueCounts(['ok', 'unknown']);
    expect(ok).toEqual({ failing: 0, degraded: 0, watch: 0 });
    expect(issueText(ok)).toBe('');
    expect(worstIssue(ok)).toBeNull();
  });

  it("a table's counts are over every row (pre-cap), by the row's worst cell", () => {
    const r = instant([
      { labels: { host: 'a' }, value: 95 },
      { labels: { host: 'b' }, value: 10 },
      { labels: { host: 'c' }, value: 85 },
      { labels: { host: 'd' }, value: 92 },
      { labels: { host: 'e' }, value: 60 },
    ]);
    const ctx = { unit: { kind: 'none' } as const, legendFormat: null };
    const m = tableModel(
      [{ ref: 'A', legendFormat: null, result: r }],
      null,
      DEFAULT_TABLE_OPTIONS,
      {
        ...ctx,
        thresholds: TH,
      },
    );
    expect(tableIssues(m)).toEqual({ failing: 2, degraded: 1, watch: 1 });
    // The first worst row in view order: rows 3 then 0 when the order puts 3 first.
    expect(firstIssue(m, Uint32Array.from([1, 3, 0, 2, 4]), 'failing')).toBe(1);
    expect(firstIssue(m, Uint32Array.from([1, 2, 4]), 'failing')).toBeNull();
    const none = tableModel(
      [{ ref: 'A', legendFormat: null, result: r }],
      null,
      DEFAULT_TABLE_OPTIONS,
      {
        ...ctx,
        thresholds: null,
      },
    );
    expect(tableIssues(none)).toBeNull();
  });
});
