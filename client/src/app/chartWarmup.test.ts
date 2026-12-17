/**
 * unit:chart-warmup (#649, #752 review r1): a chart route starts the PromQL language at once and the
 * engine after the first paint, each once. A board's PromQL warm-up is skipped only when a cached
 * copy of that board shows no PromQL panel; a board never seen starts it at route start, beside
 * (before) the board's own request.
 */
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { Board, PanelSpec } from '../api/types';
import type { LangId } from '../editor/lang/types';
import { panel } from '../test/boardTestKit';
import { cachedBoardLanguages, createChartWarmup, isChartPath } from './chartWarmup';

function harness(cached: (pathname: string) => readonly LangId[] | null = () => null) {
  const painted: (() => void)[] = [];
  const d = {
    language: vi.fn(),
    engine: vi.fn(),
    afterPaint: (run: () => void) => {
      painted.push(run);
    },
    boardLanguages: cached,
  };
  const paint = (): void => {
    for (const run of painted.splice(0)) run();
  };
  return { d, paint, warm: createChartWarmup(d) };
}

const TEXT: PanelSpec = {
  id: 'p-9',
  title: 'Notes',
  grid: { x: 0, y: 0, w: 6, h: 4 },
  vis: { kind: 'text', options: { mode: 'markdown', content: 'x' } },
} as unknown as PanelSpec;

function board(uid: string, panels: PanelSpec[]): Board {
  return {
    uid,
    title: uid,
    version: 1,
    updatedAt: '2026-11-19T12:00:00Z',
    updatedBy: 'Ada',
    etag: '1',
    spec: { title: uid, panels, sections: [] },
  };
}

describe('unit:chart-warmup', () => {
  it.each([
    ['/t/demo/board/b-1', true],
    ['/t/demo/explore/metrics', true],
    ['/t/demo/boards', false],
    ['/t/demo/explore/logs', false],
    ['/t/demo/alerts/rules', false],
    ['/t/demo/admin', false],
    ['/t/demo/board/b-1/extra', false],
    ['/signed-out', false],
  ])('isChartPath(%s) = %s', (path, want) => {
    expect(isChartPath(path)).toBe(want);
  });

  it('a board never seen: the language at once (before its request), the engine after the paint', () => {
    const order: string[] = [];
    const { d, paint, warm } = harness(() => {
      order.push('cache');
      return null;
    });
    d.language.mockImplementation(() => order.push('language'));
    warm('/t/demo/board/b-1');
    order.push('board request');
    expect(order).toEqual(['cache', 'language', 'board request']);
    expect(d.engine).not.toHaveBeenCalled();
    paint();
    expect(d.engine).toHaveBeenCalledTimes(1);
    // A later navigation (another board, a variable pick revalidating) starts nothing again.
    warm('/t/demo/board/b-2');
    warm('/t/demo/explore/metrics');
    paint();
    expect(d.language).toHaveBeenCalledTimes(1);
    expect(d.engine).toHaveBeenCalledTimes(1);
  });

  it('a cached PromQL board: the language at once, before its request', () => {
    const order: string[] = [];
    const { d, warm } = harness(() => ['promql']);
    d.language.mockImplementation(() => order.push('language'));
    warm('/t/demo/board/b-1');
    order.push('board request');
    expect(order).toEqual(['language', 'board request']);
  });

  it('a cached board without PromQL skips the language; a board never seen later starts it', () => {
    const cache = new Map<string, LangId[]>([
      ['/t/demo/board/b-text', []],
      ['/t/demo/board/b-logs', ['logql']],
    ]);
    const { d, paint, warm } = harness((p) => cache.get(p) ?? null);
    warm('/t/demo/board/b-text');
    warm('/t/demo/board/b-logs');
    paint();
    expect(d.language).not.toHaveBeenCalled();
    expect(d.engine).toHaveBeenCalledTimes(1);
    warm('/t/demo/board/b-new');
    expect(d.language).toHaveBeenCalledTimes(1);
  });

  it('a page without charts starts nothing; a chart page later does', () => {
    const { d, paint, warm } = harness();
    for (const p of ['/t/demo/boards', '/t/demo/alerts/rules', '/t/demo/explore/logs']) warm(p);
    paint();
    expect(d.language).not.toHaveBeenCalled();
    expect(d.engine).not.toHaveBeenCalled();
    warm('/t/demo/explore/metrics');
    paint();
    expect(d.language).toHaveBeenCalledTimes(1);
    expect(d.engine).toHaveBeenCalledTimes(1);
  });
});

describe('unit:chart-warmup cachedBoardLanguages', () => {
  it('reads the board query cache: null when absent, else its panels’ languages', () => {
    const qc = new QueryClient();
    const read = cachedBoardLanguages(qc);
    expect(read('/t/demo/board/b-1')).toBeNull();
    expect(read('/t/demo/explore/metrics')).toBeNull();
    qc.setQueryData(['board', 'demo', 'b-1'], board('b-1', [TEXT]));
    qc.setQueryData(['board', 'demo', 'b-2'], board('b-2', [panel('p-1', 'Rate', 'up')]));
    expect(read('/t/demo/board/b-1')).toEqual([]);
    expect(read('/t/demo/board/b-2')).toEqual(['promql']);
    // Another tenant's copy is not this board's.
    expect(read('/t/other/board/b-2')).toBeNull();
  });
});
