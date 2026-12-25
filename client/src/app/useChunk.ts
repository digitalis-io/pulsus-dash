/**
 * An on-demand chunk's value in a view (#769), through its `chunkLoader`. A view that is mounted
 * once its chunk is in has the value in its first render, with no fallback in between. A failed load
 * is a state of this view alone: nothing throws, so the page around it stays as it is. `lazy` of
 * React would throw to the page's error boundary, and keep the failure until a reload.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { ChunkLoader } from './chunkLoader';

export type Chunk<T> =
  | { readonly kind: 'ready'; readonly value: T }
  | { readonly kind: 'loading' }
  /** `busy`: Retry was pressed, and its answer is still to come. */
  | { readonly kind: 'failed'; readonly busy: boolean; readonly retry: () => void };

export function useChunk<T>(loader: ChunkLoader<T>): Chunk<T> {
  const value = useSyncExternalStore(loader.subscribe, loader.loaded);
  const [state, setState] = useState<'loading' | 'failed' | 'retrying'>('loading');
  const load = useCallback(() => {
    loader.load().catch(() => {
      setState('failed');
    });
  }, [loader]);
  const missing = value === null;
  useEffect(() => {
    if (missing) load();
  }, [missing, load]);
  const retry = useCallback(() => {
    setState('retrying');
    load();
  }, [load]);
  if (value !== null) return { kind: 'ready', value };
  return state === 'loading'
    ? { kind: 'loading' }
    : { kind: 'failed', busy: state === 'retrying', retry };
}
