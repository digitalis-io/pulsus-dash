/**
 * When what belongs to the board tree may load (#877): once the browser is idle, and on a board's page
 * only after its panels have asked for their data (`afterBoard.ts`).
 */
import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { afterBoard } from './afterBoard';

/** Calls `go` then, while `on`. `board`: the board on the page. */
export function useQuiet(on: boolean, tenant: string, board: string | null, go: () => void): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!on) return undefined;
    // Safari has no idle callback: its timer runs after the first paint.
    const idle = typeof requestIdleCallback === 'function';
    let id = 0;
    const whenIdle = (): void => {
      id = idle ? requestIdleCallback(go, { timeout: 2000 }) : window.setTimeout(go);
    };
    let endWait: (() => void) | null = null;
    if (board === null) whenIdle();
    else endWait = afterBoard(queryClient, tenant, board, whenIdle);
    return () => {
      endWait?.();
      if (idle) cancelIdleCallback(id);
      else window.clearTimeout(id);
    };
  }, [on, queryClient, tenant, board, go]);
}
