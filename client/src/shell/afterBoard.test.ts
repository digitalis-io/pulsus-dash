/** `unit:board-tree-after-board` (#877): the menu's tree waits for the board on the page. */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { afterBoard, BOARD_MAX_MS, QUERIES_MAX_MS } from './afterBoard';

const never = (): Promise<never> => new Promise(() => undefined);

describe('unit:board-tree-after-board', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const board = ['board', 'demo', 'b-1'];
  /** A board with `n` panels, and `inSection` more in a section. */
  const panels = (n: number, inSection = 0) => {
    const list = (k: number) => Array.from({ length: k }, () => ({}));
    return { spec: { panels: list(n), sections: [{ panels: list(inSection) }] } };
  };
  const start = () => {
    const qc = new QueryClient();
    const go = vi.fn();
    return { qc, go, end: afterBoard(qc, 'demo', 'b-1', go) };
  };

  it('goes with the first panel query, not with the board', async () => {
    const { qc, go } = start();
    void qc.query({ queryKey: board, queryFn: never });
    await vi.advanceTimersByTimeAsync(500);
    qc.setQueryData(board, panels(2));
    await vi.advanceTimersByTimeAsync(QUERIES_MAX_MS - 1);
    expect(go).not.toHaveBeenCalled();
    void qc.query({ queryKey: ['data', 'panel', 'demo', 'p1'], queryFn: never });
    await vi.advanceTimersByTimeAsync(0);
    expect(go).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(BOARD_MAX_MS);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('a board with all its panels in sections waits too', async () => {
    const { qc, go } = start();
    qc.setQueryData(board, panels(0, 2));
    await vi.advanceTimersByTimeAsync(QUERIES_MAX_MS - 1);
    expect(go).not.toHaveBeenCalled();
    void qc.query({ queryKey: ['data', 'panel', 'demo', 'p1'], queryFn: never });
    await vi.advanceTimersByTimeAsync(0);
    expect(go).toHaveBeenCalledTimes(1);
  });

  it('a board without panels, or that failed: at once', async () => {
    const a = start();
    a.qc.setQueryData(board, panels(0));
    await vi.advanceTimersByTimeAsync(0);
    expect(a.go).toHaveBeenCalledTimes(1);
    const b = start();
    b.qc
      .query({ queryKey: board, queryFn: () => Promise.reject(new Error('x')), retry: false })
      .catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(b.go).toHaveBeenCalledTimes(1);
  });

  it('never waits for ever: panels that send nothing, and no board', async () => {
    const a = start();
    a.qc.setQueryData(board, panels(1));
    await vi.advanceTimersByTimeAsync(QUERIES_MAX_MS);
    expect(a.go).toHaveBeenCalledTimes(1);
    const b = start();
    await vi.advanceTimersByTimeAsync(BOARD_MAX_MS - 1);
    expect(b.go).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(b.go).toHaveBeenCalledTimes(1);
  });

  it('ended, it starts nothing', async () => {
    const { qc, go, end } = start();
    end();
    qc.setQueryData(board, panels(0));
    await vi.advanceTimersByTimeAsync(BOARD_MAX_MS);
    expect(go).not.toHaveBeenCalled();
  });
});
