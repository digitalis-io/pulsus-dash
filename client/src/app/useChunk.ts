/**
 * An on-demand chunk's value in a view (#769), through its `chunkLoader`. A view that is mounted
 * once its chunk is in has the value in its first render, with no fallback in between. A failed load
 * is a state of this view alone: nothing throws, so the page around it stays as it is. `lazy` of
 * React would throw to the page's error boundary, and keep the failure until a reload.
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type { FailedLoad } from '../kit/LoadFailed';
import type { ChunkLoader } from './chunkLoader';

export type Chunk<T> =
  | { readonly kind: 'ready'; readonly value: T }
  | { readonly kind: 'loading' }
  /** For `LoadFailed`. */
  | (FailedLoad & { readonly kind: 'failed' });

export function useChunk<T>(loader: ChunkLoader<T>): Chunk<T> {
  const value = useSyncExternalStore(loader.subscribe, loader.loaded);
  /** Null: none has failed. */
  const [failed, setFailed] = useState<Omit<FailedLoad, 'retry'> | null>(null);
  const load = useCallback(() => {
    loader.load().catch(() => {
      setFailed((f) => ({ busy: false, again: f !== null && (f.again || f.busy) }));
    });
  }, [loader]);
  const missing = value === null;
  useEffect(() => {
    if (missing) load();
  }, [missing, load]);
  const retry = useCallback(() => {
    setFailed((f) => ({ busy: true, again: f?.again === true }));
    load();
  }, [load]);
  if (value !== null) return { kind: 'ready', value };
  return failed === null ? { kind: 'loading' } : { kind: 'failed', ...failed, retry };
}
