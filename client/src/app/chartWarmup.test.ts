/** unit:chart-warmup (#649): a chart route starts the PromQL language and the engine early, once. */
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

  it('a board: the language at once, the engine after the first paint, each once', () => {
    const { d, paint, warm } = harness();
    warm('/t/demo/board/b-1');
    expect(d.language).toHaveBeenCalledTimes(1);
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
