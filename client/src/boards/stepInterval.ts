/**
 * The text of a data interval or a minimum step (ADR-0092, board spec v37). Apart from `minStep.ts`: the
 * spec's check is in the first load, the panels' run is not.
 */
import { UNIT_MS } from '../state/timeExpr';
import { referencedVariables } from './variableRefs';

/** The data interval of a query without one: PulsusDB's scrape interval. */
export const DEFAULT_INTERVAL_MS = 15_000;

/** `s` in ms: a whole number of s, m, h or d from 15 s to 1 d (the Go `stepDuration`); else null. */
export function intervalMs(s: string): number | null {
  const m = /^([1-9]\d{0,4})([smhd])$/.exec(s);
  const ms = Number(m?.[1]) * UNIT_MS[(m?.[2] ?? 's') as 's'];
  return ms >= DEFAULT_INTERVAL_MS && ms <= 86_400_000 ? ms : null;
}

/** The variable that `s` is, `$name` or `${name}` and nothing else (the Go `stepVariable`); else null. */
export function intervalVariable(s: string): string | null {
  const name = referencedVariables(s)[0] ?? null;
  return s === `$${name ?? ''}` || s === `\${${name ?? ''}}` ? name : null;
}

/** Whether a setting can be saved. */
export const isInterval = (s: string): boolean =>
  intervalMs(s) !== null || intervalVariable(s) !== null;
