/**
 * An expression's sources are not ranked (#543; SRF-079, T07 §4.14): a data ref an expression
 * names runs per step, as the expression's expansion does, so the expression is computed over the
 * series the panel shows; the source's note says why.
 */
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec, RangeRequest } from '../api/types';
import type { RangeResult } from '../data/decode';
import { resetQueryLanguages } from './useQueryLanguage';
import { lastData, openBoard, ready, reqs, settled, show } from '../test/boardPanelKit';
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
