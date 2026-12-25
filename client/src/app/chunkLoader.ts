/**
 * The loader of every on-demand chunk (#752): the panel and widget editors, the panel's alert
 * dialogs, the log stream and the views of `useChunk`. It holds one import at a time and keeps the
 * loaded value, so a later use renders it directly. A failed import is forgotten, so the next load
 * imports again (Retry). In a build that import first requests again the chunk's stylesheets whose
 * requests failed (`chunkPreload.ts`, #769).
 */

export interface ChunkLoader<T> {
  /** The value, once its import has resolved. */
  readonly loaded: () => T | null;
  /** Calls `changed` once the value is in; returns the end of it. */
  readonly subscribe: (changed: () => void) => () => void;
  /** Starts the import (one at a time); after a failure, imports again. */
  load(): Promise<T>;
  /** Tests only: forgets the import, and imports with `importer` from now on (omitted: the original). */
  reset(importer?: () => Promise<T>): void;
}

export function chunkLoader<T>(importer: () => Promise<T>): ChunkLoader<T> {
  let current = importer;
  let pending: Promise<T> | null = null;
  let done: T | null = null;
  const views = new Set<() => void>();
  return {
    loaded: () => done,
    subscribe(changed) {
      views.add(changed);
      return () => {
        views.delete(changed);
      };
    },
    load() {
      pending ??= Promise.resolve()
        .then(current)
        .then(
          (v) => {
            done = v;
            for (const changed of views) changed();
            return v;
          },
          (e: unknown) => {
            pending = null;
            throw e;
          },
        );
      return pending;
    },
    reset(next) {
      current = next ?? importer;
      pending = null;
      done = null;
    },
  };
}
