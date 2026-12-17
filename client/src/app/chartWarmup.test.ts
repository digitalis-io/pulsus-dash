/**
 * unit:chart-warmup (#649): a chart route starts the engine early, once; Explore › Metrics the PromQL
 * language too. A board starts no language here (#752): its panels' languages start with the board's
 * read (`boardLanguages`), so a board without queries loads no editor chunk.
 */
import { describe, expect, it, vi } from 'vitest';
import { createChartWarmup, isChartPath } from './chartWarmup';

function harness() {
  const painted: (() => void)[] = [];
  const d = {
    language: vi.fn(),
    engine: vi.fn(),
    afterPaint: (run: () => void) => {
      painted.push(run);
    },
  };
  const paint = (): void => {
    for (const run of painted.splice(0)) run();
  };
  return { d, paint, warm: createChartWarmup(d) };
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

  it('a board: the engine after the first paint, once, and no language (#752)', () => {
    const { d, paint, warm } = harness();
    warm('/t/demo/board/b-1');
    expect(d.engine).not.toHaveBeenCalled();
    paint();
    expect(d.engine).toHaveBeenCalledTimes(1);
    expect(d.language).not.toHaveBeenCalled();
    // A later navigation (another board, a variable pick revalidating) starts nothing again.
    warm('/t/demo/board/b-2');
    paint();
    expect(d.engine).toHaveBeenCalledTimes(1);
    expect(d.language).not.toHaveBeenCalled();
  });

  it('Explore › Metrics: the language at once, the engine after the first paint, each once', () => {
    const { d, paint, warm } = harness();
    warm('/t/demo/explore/metrics');
    expect(d.language).toHaveBeenCalledTimes(1);
    expect(d.engine).not.toHaveBeenCalled();
    paint();
    expect(d.engine).toHaveBeenCalledTimes(1);
    warm('/t/demo/explore/metrics');
    warm('/t/demo/board/b-1');
    paint();
    expect(d.language).toHaveBeenCalledTimes(1);
    expect(d.engine).toHaveBeenCalledTimes(1);
  });

  it('a board, then Explore › Metrics: the language starts with Explore, the engine once', () => {
    const { d, paint, warm } = harness();
    warm('/t/demo/board/b-1');
    paint();
    warm('/t/demo/explore/metrics');
    paint();
    expect(d.language).toHaveBeenCalledTimes(1);
    expect(d.engine).toHaveBeenCalledTimes(1);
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
