/**
 * An expression's sources are not ranked (#543; SRF-079, T07 §4.14): a data ref an expression
 * names runs per step, as the expression's expansion does, so the expression is computed over the
 * series the panel shows; the source's note says why.
 */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec, RangeRequest } from '../api/types';
import type { RangeResult } from '../data/decode';
import { resetQueryLanguages } from './useQueryLanguage';
import { flush, lastData, openBoard, ready, reqs, settled, show } from '../test/boardPanelKit';
import { panelOf } from '../test/boardTestKit';
import { plannedAs, range, ser } from '../test/exploreTestKit';
import { fakeEditorSource } from '../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../test/fakeIntersectionObserver';
import { F } from '../test/fakePromSource';
import { installResizeObserver } from '../test/fakeResizeObserver';

vi.mock('../editor/editor', () => import('../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
});

afterEach(() => {
  cleanup();
  uninstallIntersectionObserver();
});

const A = 'topk(1, x)';
const EXPANDED = `(${A}\n) * 2`;

const panel: DataPanelSpec = {
  id: 'p-1',
  title: 'Top and double',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  queries: [
    { ref: 'A', lang: 'promql', text: A },
    { ref: 'B', lang: 'expression', text: 'A * 2' },
  ],
  vis: { kind: 'line' },
};

/** The per-step answers: the winner changes between the two steps. */
function answer(_tenant: string, req: RangeRequest): Promise<RangeResult> {
  const m = req.query === EXPANDED ? 2 : 1;
  return Promise.resolve(
    range(
      [ser(1, { s: '2' }, [3 * m, NaN]), ser(2, { s: '1' }, [NaN, 5 * m])],
      undefined,
      plannedAs(req.query),
    ),
  );
}

describe('expression source', () => {
  it('A and B send no rank; B is 2 × the displayed A at both steps; the note says why', async () => {
    const t = openBoard([panel]);
    t.range.mockImplementation(answer);
    await ready(panel.title);
    show(panel.title);
    await settled(t, panel.title);
    await waitFor(() => {
      expect(reqs(t).map((r) => r.query)).toContain(EXPANDED);
    });
    for (const r of reqs(t)) expect(r.rank).toBeUndefined();
    await waitFor(() => {
      const d = lastData(t, panel.title);
      expect(d?.kind === 'series' ? d.series.length : 0).toBe(4);
    });
    const d = lastData(t, panel.title);
    const series = d?.kind === 'series' ? d.series : [];
    const values = series.map((s) => Array.from(s.values));
    const [a1, a2, b1, b2] = values;
    for (const [a, b] of [
      [a1, b1],
      [a2, b2],
    ] as const) {
      a?.forEach((v, i) => {
        const w = b?.[i];
        if (Number.isNaN(v)) expect(w).toBeNaN();
        else expect(w).toBe(2 * v);
      });
    }
    await waitFor(() => {
      const note = panelOf(panel.title).querySelector('[data-rank-note]');
      expect(note?.textContent).toBe('A: Per step: used by expression B');
    });
  });
});

// Review r1 (#543): an expression's sources are those of the text it runs, not of its unrun draft.
describe('expression source: the run text, not the draft', () => {
  const TA = 'topk(1, a)';
  const TB = 'topk(1, b)';
  const two: DataPanelSpec = {
    id: 'p-1',
    title: 'Two tops',
    grid: { x: 0, y: 0, w: 6, h: 8 },
    queries: [
      { ref: 'A', lang: 'promql', text: TA },
      { ref: 'B', lang: 'promql', text: TB },
      { ref: 'C', lang: 'expression', text: 'B * 2' },
    ],
    vis: { kind: 'line' },
  };
  function ranked(_tenant: string, req: RangeRequest): Promise<RangeResult> {
    return Promise.resolve(
      range(
        [ser(1, { s: '1' }, [1, 2])],
        undefined,
        plannedAs(
          req.query,
          req.rank === undefined
            ? {}
            : { rank: { applied: true, op: 'topk', k: 1, grouped: false, by: req.rank } },
        ),
      ),
    );
  }

  it('an unrun edit of C to A * 2 keeps B per step and A ranked; the note matches', async () => {
    const t = openBoard([two]);
    t.range.mockImplementation(ranked);
    await ready(two.title);
    show(two.title);
    await settled(t, two.title);
    await t.user.click(await screen.findByRole('button', { name: 'Edit board' }));
    await screen.findByRole('button', { name: 'Done' });
    await t.user.click(screen.getByRole('button', { name: `Panel menu: ${two.title}` }));
    await t.user.click(await screen.findByRole('menuitem', { name: 'Edit panel' }));
    const d = await screen.findByRole('dialog', { name: 'Edit panel' });
    const before = reqs(t).length;
    // The draft names A; the run text still names B (no Enter, no blur).
    fireEvent.change(await within(d).findByRole('textbox', { name: 'Expression C' }), {
      target: { value: 'A * 2' },
    });
    const note = 'A: Top 1 by mean over the range · B: Per step: used by expression C';
    await waitFor(() => {
      expect(
        [...document.querySelectorAll('[data-rank-note]')].map((n) => n.textContent),
      ).toContain(note);
    });
    for (const r of reqs(t).slice(before)) {
      if (r.query === TB) expect(r.rank).toBeUndefined();
      if (r.query === TA) expect(r.rank).toBe('mean');
    }
    for (const n of document.querySelectorAll('[data-rank-note]')) {
      expect(n.textContent).toBe(note);
    }
  });
});

// #551 (SRF-079, T07-032): one instant query is one set; an instant run ranks nothing, so neither a
// source nor its expression carries a rank or a note.
describe('an instant multi-query panel', () => {
  it('an instant multi-query panel ranks nothing and notes nothing', async () => {
    const p: DataPanelSpec = {
      ...panel,
      title: 'Top now',
      queries: [
        { ref: 'A', lang: 'promql', text: 'topk(3, x)' },
        { ref: 'B', lang: 'expression', text: 'A * 2' },
      ],
      vis: { kind: 'barchart', options: { queryType: 'instant' } },
    };
    const t = openBoard([p]);
    await ready(p.title);
    show(p.title);
    await waitFor(() => {
      expect(t.instant.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    await flush();
    expect(reqs(t)).toHaveLength(0);
    for (const c of t.instant.mock.calls) expect(c[1]).not.toHaveProperty('rank');
    expect(document.querySelector('[data-rank-note]')).toBeNull();
  });
});

// #849: one step for all of a panel's queries: the line's as soon as one window doesn't grow with it.
it.each([
  ['rate(b[$__rate_interval])', false],
  ['b', true],
])('bars of a rate beside %s: every query has one step', async (text, line) => {
  const t = openBoard([
    {
      ...panel,
      queries: [
        { ref: 'A', lang: 'promql', text: 'rate(a[$__rate_interval])' },
        { ref: 'B', lang: 'promql', text },
      ],
      vis: { kind: 'bars' },
    },
  ]);
  await ready(panel.title);
  show(panel.title);
  await waitFor(() => {
    expect(reqs(t)).toHaveLength(2);
  });
  const steps = [...new Set(reqs(t).map((r) => r.stepMs))];
  expect(steps).toHaveLength(1);
  expect((steps[0] ?? 0) <= 15_000).toBe(line);
});
