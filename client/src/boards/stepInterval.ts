/**
 * The text of a data interval or a minimum step (ADR-0092, board spec v37). Apart from `minStep.ts`: the
 * spec's check is in the first load, the panels' run is not.
 */

/** The data interval of a query without one: PulsusDB's scrape interval. */
export const DEFAULT_INTERVAL_MS = 15_000;
const SECONDS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3600, d: 86400 };

/** `s` in ms: a whole number of s, m, h or d from 15 s to 1 d (the Go `stepDuration`); else null. */
export function intervalMs(s: string): number | null {
  const m = /^([1-9]\d{0,4})([smhd])$/.exec(s);
  const ms = Number(m?.[1]) * (SECONDS[m?.[2] ?? ''] ?? 0) * 1000;
  return ms >= DEFAULT_INTERVAL_MS && ms <= 86_400_000 ? ms : null;
}

/** The variable that `s` is, `$name` or `${name}` and nothing else (the Go `stepVariable`); else null. */
export function intervalVariable(s: string): string | null {
  const m = /^\$(?!\{?__)(?:([A-Za-z_]\w{0,63})|\{([A-Za-z_]\w{0,63})\})$/.exec(s);
  return m?.[1] ?? m?.[2] ?? null;
}

/** Whether a setting can be saved. */
export const isInterval = (s: string): boolean =>
  intervalMs(s) !== null || intervalVariable(s) !== null;
