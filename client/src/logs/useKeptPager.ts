/**
 * The lines shown while others are read: those of the pager before, until the new one has answered. A pager that is done
 * with keeps its lines but reads no more. Never across `scope` (another tenant's, or another set of filters).
 */
import { useState } from 'react';
import type { LogPager, LogPagerState } from './logPager';

export interface ShownPager {
  readonly pager: LogPager | null;
  readonly state: LogPagerState | null;
  /** They are the lines from before. */
  readonly old: boolean;
}

/** `stays`: the pager has failed in a way that leaves the lines before worth showing. */
export function useKeptPager(
  pager: LogPager | null,
  state: LogPagerState | null,
  scope: string,
  stays = false,
): ShownPager {
  const [kept, setKept] = useState<{
    readonly pager: LogPager;
    readonly state: LogPagerState;
    readonly scope: string;
  } | null>(null);
  const has = pager !== null && state?.phase === 'streams';
  if (has && (kept?.pager !== pager || kept.state !== state || kept.scope !== scope)) {
    setKept({ pager, state, scope });
  } else if (!has && kept !== null && kept.scope !== scope) setKept(null);
  const waits = state === null || state.phase === 'pending' || (state.phase === 'failed' && stays);
  return waits && kept !== null && kept.scope === scope
    ? { pager: kept.pager, state: kept.state, old: true }
    : { pager, state, old: false };
}
