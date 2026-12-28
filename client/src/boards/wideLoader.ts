/**
 * The check of `wideUses.ts` (#888 A3f), loaded when a variable's All is too long to send as its values.
 * Until it is there nothing is sent, and without it the list counts as too long: `.+` is never sent
 * unchecked.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { chunkLoader } from '../app/chunkLoader';
import type { ShownState } from './boardRunContext';
import type { QueryRef } from './panelQueries';
import type { RefRun } from './refRuns';
import type { WideCheck, WideUses } from './resolveVariables';
import { referencedVariables } from './variableRefs';

export const wideUsesLoader = chunkLoader<WideCheck>(async () => {
  const m = await import('./wideUses');
  return m.wideUse;
});

/** The check while `needed`: loading, there, or failed to load. */
export function useWideUses(needed: boolean): WideUses {
  const check = useSyncExternalStore(wideUsesLoader.subscribe, wideUsesLoader.loaded);
  const [failed, setFailed] = useState(false);
  const missing = needed && check === null;
  useEffect(() => {
    if (!missing) return;
    wideUsesLoader.load().catch(() => {
      setFailed(true);
    });
  }, [missing]);
  return check ?? (failed ? 'failed' : 'loading');
}

/** The variables that a panel names whose All can't be sent as its values: every ref's run text, and its settings. */
export function wideNames(
  refs: readonly Pick<RefRun, 'text'>[],
  settings: string,
  states: ReadonlyMap<string, ShownState>,
): string[] {
  const text = [...refs.map((r) => r.text), settings].join('\n');
  return referencedVariables(text).filter((n) => states.get(n)?.wide !== undefined);
}

/**
 * Whether the panel may take every value of the label for `name`: every use in every ref is the entire value
 * of a `=~` matcher, and none is in a setting of its step.
 */
export function wideInPanel(
  check: WideCheck,
  refs: readonly (Pick<RefRun, 'lang' | 'text'> & { readonly ref?: QueryRef })[],
  settings: string,
  name: string,
): boolean {
  return (
    !referencedVariables(settings).includes(name) && refs.every((r) => check(r.lang, r.text, name))
  );
}
