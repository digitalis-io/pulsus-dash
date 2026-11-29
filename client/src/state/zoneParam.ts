/**
 * The session's time zone in the URL (#294): the key `tz`, a zone name the browser knows. A board
 * opens with its saved zone there (`boardTimeInit`); the time range dialog sets or removes it. No
 * key, or a name the browser does not know, is the browser's zone. Like the refresh interval, it is
 * the viewer's for the session: never saved by a change, and kept by every Context write (`rest`).
 */
import { createElement, useContext, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import type { SearchParamPair } from './contextSearch';
import { TimeZoneContext } from './timeZone';

export const ZONE_KEY = 'tz';

const known = new Map<string, boolean>();

/** Whether `z` is a zone name `Intl` accepts (cached per name). */
export function isZoneName(z: string): boolean {
  let ok = known.get(z);
  if (ok === undefined) {
    try {
      new Intl.DateTimeFormat('en-GB', { timeZone: z });
      ok = true;
    } catch {
      ok = false;
    }
    known.set(z, ok);
  }
  return ok;
}

/** The URL's zone: its first `tz` when it is a known zone name, else null (the browser's). */
export function zoneParam(p: URLSearchParams): string | null {
  const z = p.get(ZONE_KEY);
  return z !== null && z !== '' && isZoneName(z) ? z : null;
}

/** `rest` with `tz` set to `zone` or removed when `zone` is null, in key order. */
export function withZoneParam(
  rest: readonly SearchParamPair[],
  zone: string | null,
): SearchParamPair[] {
  const out: SearchParamPair[] = [];
  let placed = false;
  for (const [k, v] of rest) {
    if (k !== ZONE_KEY) out.push([k, v]);
    else if (zone !== null && !placed) {
      out.push([k, zone]);
      placed = true;
    }
  }
  if (zone !== null && !placed) out.push([ZONE_KEY, zone]);
  // In key order, as `readContextSearch` keeps the rest (stable; UTF-16 code units).
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** Provides the URL's zone, or the zone of the provider above when the URL has none. */
export function UrlTimeZone({ children }: { readonly children: ReactNode }) {
  const [params] = useSearchParams();
  const base = useContext(TimeZoneContext);
  return createElement(TimeZoneContext.Provider, { value: zoneParam(params) ?? base }, children);
}
