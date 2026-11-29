/**
 * The board's time on first open (plan #64 §3.12, §4.6, A.8; IA-002, IA-022): a link without a
 * time opens on the saved board time (or the default), and a board link applies the saved time over
 * the URL's. `boardTimeInit` is the one navigation the first-open effect makes; `isTimeReady` says
 * when the URL holds the target, which opens the board's time gate (no panel plans before it).
 */
import type { TimeRangeSpec } from '../api/types';
import { contextReducer } from '../state/contextReducer';
import {
  contextSearchString,
  readContextSearch,
  type ContextSearch,
  type RefreshInterval,
} from '../state/contextSearch';
import { withZoneParam, ZONE_KEY } from '../state/zoneParam';
import { BROWSER_ZONE } from './spec';

export interface TimeInit {
  /** The full search to navigate to (formatted as `normalisedSearch` does). */
  readonly search: string;
  /** The Context strings it carries. */
  readonly from: string;
  readonly to: string;
  /** `from` or `to` differ from the URL's parsed values. */
  readonly tick: boolean;
}

export type TimeTarget = TimeInit | 'url';

/**
 * Pure. The one navigation the first-open effect makes, or null when the URL's time stands. The
 * saved refresh and zone (board spec v13, #294) apply where the saved time does: on a URL without a
 * time (unless it has its own `refresh` or `tz`) and on a board link. A saved zone `browser`
 * removes the URL's `tz`.
 */
export function boardTimeInit(a: {
  readonly search: string;
  readonly linkState: boolean;
  readonly saved: TimeRangeSpec | undefined;
  readonly savedRefresh?: RefreshInterval | undefined;
  readonly savedZone?: string | undefined;
  readonly nowMs: number;
  readonly timeZone: string;
}): TimeInit | null {
  const env = { nowMs: a.nowMs, timeZone: a.timeZone };
  const params = new URLSearchParams(a.search);
  const { search: parsed, rest } = readContextSearch(params, env);
  const fresh = !params.has('from') && !params.has('to');
  if (!fresh && !a.linkState) return null; // I4
  // A saved time the reducer rejects leaves the parsed (or default) window as the target.
  let next =
    a.saved === undefined
      ? parsed
      : contextReducer(parsed, { type: 'setRange', from: a.saved.from, to: a.saved.to }, env);
  if (a.savedRefresh !== undefined && (a.linkState || !params.has('refresh'))) {
    next = { ...next, refresh: a.savedRefresh };
  }
  const nextRest =
    a.savedZone !== undefined && (a.linkState || !params.has(ZONE_KEY))
      ? withZoneParam(rest, a.savedZone === BROWSER_ZONE ? null : a.savedZone)
      : rest;
  const search = contextSearchString(next, nextRest);
  const init = {
    search,
    from: next.from,
    to: next.to,
    tick: next.from !== parsed.from || next.to !== parsed.to,
  };
  if (fresh) return init; // I1, I2
  // I3: a board link over the URL's own time; nothing when it already holds the saved values.
  return search === contextSearchString(parsed, rest) ? null : init;
}

/** The URL holds `from` and `to`, and they are the target's (always true for 'url'). */
export function isTimeReady(
  t: TimeTarget | undefined,
  params: URLSearchParams,
  search: ContextSearch,
): boolean {
  if (t === undefined) return false;
  if (t === 'url') return true;
  return params.has('from') && params.has('to') && search.from === t.from && search.to === t.to;
}
