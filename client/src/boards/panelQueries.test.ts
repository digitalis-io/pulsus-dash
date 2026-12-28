/// <reference types="node" />
/**
 * A panel's queries A–D (board spec v15, #204; SRF-030, T07 §4.14 v1): the refs of either form,
 * the first data query, the canonical form an edit writes, and the client's expansion of an
 * expression into one query text.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../api/types';
import {
  MAX_PANEL_QUERIES,
  nextRef,
  panelQueries,
  primaryQuery,
  savedRunTexts,
  withQueries,
  type RefQuery,
} from './panelQueries';
import { expandExpression } from './refRuns';

interface ExpandCase {
  readonly name: string;
  readonly refs: Readonly<Record<string, string>>;
  readonly expr: string;
  readonly expanded: string;
}

/** `wire/fixtures/expressions/expand.json` (vitest runs in `client/`). */
const FIXTURE = JSON.parse(
  readFileSync(join(process.cwd(), '..', 'wire', 'fixtures', 'expressions', 'expand.json'), 'utf8'),
) as {
  expand: ExpandCase[];
  planner: { A: string; B: string; expr: string; expanded: string };
};

const refsOf = (r: Readonly<Record<string, string>>): RefQuery[] =>
  Object.entries(r).map(([ref, text]) => ({ ref: ref as RefQuery['ref'], lang: 'promql', text }));

const base: DataPanelSpec = {
  id: 'p-1',
  title: 'P',
  grid: { x: 0, y: 0, w: 6, h: 6 },
  query: { lang: 'promql', text: 'up' },
  vis: { kind: 'line' },
};

const multi = (
  queries: RefQuery[],
  vis: DataPanelSpec['vis'] = { kind: 'line' },
): DataPanelSpec => {
  return { id: base.id, title: base.title, grid: base.grid, queries, vis };
};

// unit:expr-expand-line-comment (T07 §4.14 v1)
describe('unit:expr-expand-line-comment', () => {
  it.each(FIXTURE.expand.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(expandExpression(c.expr, refsOf(c.refs))).toEqual({ ok: true, text: c.expanded });
  });

  it("the planner case expands to the server test's text", () => {
    const p = FIXTURE.planner;
    expect(expandExpression(p.expr, refsOf({ A: p.A, B: p.B }))).toEqual({
      ok: true,
      text: p.expanded,
    });
  });

  it('a ref that is not in the panel, an expression ref and no ref are refused', () => {
    expect(expandExpression('A / B', refsOf({ A: 'up' }))).toEqual({
      ok: false,
      reason: 'unknown',
      ref: 'B',
    });
    const refs: RefQuery[] = [
      { ref: 'A', lang: 'promql', text: 'up' },
      { ref: 'B', lang: 'expression', text: 'A * 2' },
    ];
    expect(expandExpression('B / A', refs)).toEqual({ ok: false, reason: 'expression', ref: 'B' });
    expect(expandExpression('1 + 1', refs)).toEqual({ ok: false, reason: 'none' });
  });
});

describe('panel queries (board spec v15)', () => {
  it('a one-query panel is ref A; a multi-query panel lists its refs in order', () => {
    expect(panelQueries(base)).toEqual([{ ref: 'A', lang: 'promql', text: 'up' }]);
    const p = multi([
      { ref: 'B', lang: 'promql', text: 'b' },
      { ref: 'A', lang: 'promql', text: 'a' },
      { ref: 'C', lang: 'expression', text: 'A / B' },
    ]);
    expect(panelQueries(p).map((q) => q.ref)).toEqual(['B', 'A', 'C']);
    expect(primaryQuery(p)).toEqual({ lang: 'promql', text: 'b' });
    expect(savedRunTexts(p)).toEqual({ B: 'b', A: 'a', C: 'A / B' });
  });

  it('the first free ref; none past four', () => {
    expect(nextRef(refsOf({ A: 'a' }))).toBe('B');
    expect(nextRef(refsOf({ A: 'a', C: 'c' }))).toBe('B');
    expect(nextRef(refsOf({ A: 'a', B: 'b', C: 'c', D: 'd' }))).toBeNull();
    expect(MAX_PANEL_QUERIES).toBe(4);
  });

  it('two or more refs write queries; one data ref writes query, its legend to the panel', () => {
    const two = withQueries(base, refsOf({ A: 'up', B: '' }));
    expect(two).toEqual({ queries: refsOf({ A: 'up', B: '' }), query: undefined });
    const p = multi([
      { ref: 'B', lang: 'promql', text: 'b', legendFormat: '{{job}}' },
      { ref: 'A', lang: 'promql', text: 'a' },
    ]);
    const one = withQueries(p, [{ ref: 'B', lang: 'promql', text: 'b', legendFormat: '{{job}}' }]);
    expect(one).toEqual({
      query: { lang: 'promql', text: 'b' },
      queries: undefined,
      vis: { kind: 'line', legendFormat: '{{job}}' },
    });
    // The panel's own legend name stands.
    const kept = withQueries(
      multi([{ ref: 'A', lang: 'promql', text: 'a', legendFormat: 'x' }], {
        kind: 'line',
        legendFormat: 'own',
      }),
      [{ ref: 'A', lang: 'promql', text: 'a', legendFormat: 'x' }],
    );
    expect(kept).toEqual({ query: { lang: 'promql', text: 'a' }, queries: undefined });
  });
});
