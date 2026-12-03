/**
 * The page's wiring of the range store's context gate (#562; ADR-0075). Stubs: tests first.
 */
/* eslint-disable @typescript-eslint/no-unused-vars -- stubs (tests first) */
import type { QueryClient } from '@tanstack/react-query';
import type { RangeStore } from './rangeStore';

export function watchForeground(
  _qc: QueryClient,
  _store: Pick<RangeStore, 'setForeground'>,
): () => void {
  return () => undefined;
}

export function armingEvent(_e: Event): boolean {
  return false;
}

export function armOnGesture(_doc: Document, _store: Pick<RangeStore, 'armLadder'>): () => void {
  return () => undefined;
}

export function markContext(
  _store: Pick<RangeStore, 'context' | 'onContext'>,
  _el: HTMLElement,
): () => void {
  return () => undefined;
}
