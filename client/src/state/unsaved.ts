/**
 * Unsaved changes on the page (#769). A view that holds some says so with `useUnsaved`: the browser then
 * asks before a reload or a closed tab, and `LoadFailed`, wherever it is, can say what a reload loses.
 */
import { useEffect, useSyncExternalStore } from 'react';

/** How many views hold unsaved changes. */
let holding = 0;
const watchers = new Set<() => void>();

function onUnload(e: BeforeUnloadEvent): void {
  e.preventDefault();
}

function add(n: 1 | -1): void {
  holding += n;
  if (holding > 0) window.addEventListener('beforeunload', onUnload);
  else window.removeEventListener('beforeunload', onUnload);
  for (const w of watchers) w();
}

export function useUnsaved(unsaved: boolean): void {
  useEffect(() => {
    if (!unsaved) return undefined;
    add(1);
    return () => {
      add(-1);
    };
  }, [unsaved]);
}

function subscribe(changed: () => void): () => void {
  watchers.add(changed);
  return () => {
    watchers.delete(changed);
  };
}

/** Outside a component: whether a view holds unsaved changes, and `changed` as that may change. */
export const hasUnsaved = (): boolean => holding > 0;
export const onUnsaved = subscribe;

/** The person has agreed to lose them: the browser doesn't ask again. */
export function letUnsavedGo(): void {
  window.removeEventListener('beforeunload', onUnload);
}

export const useAnyUnsaved = (): boolean => useSyncExternalStore(subscribe, hasUnsaved);
