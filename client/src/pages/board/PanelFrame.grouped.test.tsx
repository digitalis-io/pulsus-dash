/**
 * Grouped bars on a board (plan #434 §4.3, R6): until E2 draws them, a stacked or percent bar chart
 * panel of the v30 fixture shows the pending notice in place of the frame, the exact meter, and
 * the table on Shift+T.
 */
/// <reference types="node" />
import { act, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardSpec, DataPanelSpec } from '../../api/types';
import type { InstantResult, PlannedQuery, RangeResult } from '../../data/decode';
import type { SeriesFrame } from '../../data/frames';
import { keyHash } from '../../dev/keyHash';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { openBoard, ready, show } from '../../test/boardPanelKit';
import { panelOf } from '../../test/boardTestKit';
import { GROUPED } from '../../test/categoryFixtures';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installGridLayout } from '../../test/fakeLayout';
import { F } from '../../test/fakePromSource';
import { installResizeObserver, resizeAll } from '../../test/fakeResizeObserver';
import { C0, T0 } from '../../test/rangeFixtures';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

let restoreLayout: () => void = () => undefined;

beforeEach(() => {
  restoreLayout = installGridLayout();
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
  // The axis measure: 6 px per character (as `CategoryChart.test.tsx`).
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () =>
      ({
        font: '',
        measureText: (s: string) => ({ width: 6 * Array.from(s).length }),
      }) as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  cleanup();
  restoreLayout();
  uninstallIntersectionObserver();
  vi.restoreAllMocks();
});

/** `api/fixtures/board-spec/v30-grouped-bars.json` (vitest runs in `client/`). */
const V30 = JSON.parse(
  readFileSync(
    join(process.cwd(), '..', 'api', 'fixtures', 'board-spec', 'v30-grouped-bars.json'),
    'utf8',
  ),
) as BoardSpec;

const panelAt = (i: number): DataPanelSpec => {
  const p = V30.panels[i];
  if (p === undefined || p.vis.kind !== 'barchart') throw new Error('no bar chart');
  return p as DataPanelSpec;
};

const planned = (query: string): PlannedQuery => ({
  query,
  expanded: query,
  bytes: query.length,
  valueType: 'vector',
  rateCandidate: false,
  rateApplied: false,
  histogram: false,
  stepMs: 5000,
});

/** `GROUPED` as series over the 12:00 grid, each value at every step. */
const series = (steps: number): SeriesFrame[] =>
  GROUPED.map((s) => ({
    key: keyHash(s.labels),
    labels: s.labels,
    timestamps: Float64Array.from({ length: steps }, (_, i) => T0 + i * 5_000),
    values: Float64Array.from({ length: steps }, () => s.value),
  }));

const rangeAnswer = (query: string): RangeResult => ({
  planned: planned(query),
  startMs: T0,
  endMs: T0 + 10_000,
  stepMs: 5_000,
  series: series(3),
  completeness: C0,
});

const instantAnswer = (query: string): InstantResult => ({
  planned: planned(query),
  atMs: T0,
  completeness: C0,
  kind: 'series',
  resultType: 'vector',
  series: series(1),
});

describe('unit:grouped-pending-board', () => {
  it('stacked and percent panels show the notice, the meter and the table', async () => {
    const stacked = panelAt(1);
    const percent = panelAt(2);
    expect(stacked.vis.options?.groupMode).toBe('stacked');
    expect(percent.vis.options?.groupMode).toBe('percent');
    const t = openBoard([stacked, percent]);
    t.range.mockImplementation((_tenant, req) => Promise.resolve(rangeAnswer(req.query)));
    t.instant.mockImplementation((_tenant, req) => Promise.resolve(instantAnswer(req.query)));
    const titles = [stacked.title, percent.title];
    await ready(...titles);
    show(...titles);
    for (const title of titles) {
      await waitFor(() => {
        expect(panelOf(title).querySelector('[data-category-cell]'), title).not.toBeNull();
      });
    }
    // The chart cells mount with the answers: size them.
    act(() => {
      resizeAll(1000, 240);
    });
    for (const title of titles) {
      const p = panelOf(title);
      const notice = await waitFor(() => {
        const el = p.querySelector('[data-grouped-pending]');
        expect(el, title).not.toBeNull();
        return el as HTMLElement;
      });
      expect(notice).toHaveTextContent(
        'Grouped and stacked bars arrive in a later build; open the table view for the values',
      );
      expect(p.querySelector('canvas')).toBeNull();
      expect(p.querySelector('[data-chart-frame]')).toBeNull();
      expect(p.querySelector('[data-coverage-meter]')).toHaveTextContent('showing 0 of 15');
      act(() => {
        fireEvent.keyDown(notice, { key: 'T', shiftKey: true });
      });
      const grid = await within(p).findByRole('grid');
      expect(grid).toHaveAttribute('aria-rowcount', '16');
    }
    expect(t.instant).toHaveBeenCalled();
    expect(t.range).toHaveBeenCalled();
  });
});
