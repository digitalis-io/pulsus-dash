/**
 * Position and frame helpers for the log list in jsdom (#379, T26 L4): the list's own position
 * from its viewport's `data-log-index` and `data-log-offset`, and fake animation frames.
 */
import { act } from '@testing-library/react';
import { vi } from 'vitest';
import type { ScrollPos } from '../logs/viewport';

/** The list's position, read from its viewport (`[data-log-scroller]`). */
export function logPos(el: Element | null): ScrollPos {
  const h = el as HTMLElement | null;
  return {
    index: Number(h?.dataset['logIndex'] ?? NaN),
    offset: Number(h?.dataset['logOffset'] ?? NaN),
  };
}

/** `n` fake animation frames of 16 ms (`vi.useFakeTimers` with `requestAnimationFrame` and
 *  `performance` faked). */
export function frames(n: number): void {
  act(() => {
    for (let i = 0; i < n; i += 1) vi.advanceTimersByTime(16);
  });
}
