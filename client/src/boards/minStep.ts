/**
 * A panel's minimum step and its queries' data intervals (#888, ADR-0092, board spec v37): both are
 * a duration from 15 s to 1 d, or one variable that holds one. The step of the whole panel is the
 * least of the ladder at or over all of them (`chartGrid`, `logGrid`); a query's rate windows span
 * at least four of its own data interval, which its request carries. Pure.
 */
import type { DataPanelSpec, VarValue } from '../api/types';
import { panelQueries, type QueryRef, type RunTexts } from './panelQueries';
import { referencedRefs } from './refRuns';
import { DEFAULT_INTERVAL_MS, intervalMs, intervalVariable } from './stepInterval';

/** The panel's minimum step and data intervals as written (ADR-0092), for the variables they name; [] for a panel without any. */
export function settingTexts(p: DataPanelSpec): string[] {
  return [p.minStep, ...panelQueries(p).map((q) => q.dataInterval)].filter((s) => s !== undefined);
}

export interface StepLimits {
  /** The least step of the panel; 0: none. */
  readonly minMs: number;
  /** Each ref's data interval, an expression's the largest of its inputs'; none at 15 s. */
  readonly scrapeMs: Readonly<Partial<Record<QueryRef, number>>>;
  /** The settings' variables whose value is no such duration: they set nothing. */
  readonly bad: readonly string[];
}

/**
 * The settings of `p` with the values of `vars` (a variable that isn't ready is not there, and blocks
 * the run elsewhere). `texts`: what each ref runs, for the inputs of an expression.
 */
export function stepLimits(
  p: DataPanelSpec,
  vars: ReadonlyMap<string, VarValue>,
  texts: RunTexts = {},
): StepLimits {
  const bad: string[] = [];
  const read = (s: string | undefined): number => {
    if (s === undefined) return 0;
    const name = intervalVariable(s);
    if (name === null) return intervalMs(s) ?? 0;
    const v = vars.get(name);
    if (v === undefined) return 0;
    const one =
      typeof v === 'string' ? v : 'values' in v && v.values.length === 1 ? v.values[0] : '';
    const ms = intervalMs(one ?? '');
    if (ms === null && !bad.includes(name)) bad.push(name);
    return ms ?? 0;
  };
  let minMs = read(p.minStep);
  const queries = panelQueries(p);
  const own = new Map<QueryRef, number>();
  for (const q of queries) {
    const ms = read(q.dataInterval);
    own.set(q.ref, ms);
    minMs = Math.max(minMs, ms);
  }
  const scrapeMs: Partial<Record<QueryRef, number>> = {};
  for (const q of queries) {
    const ms =
      q.lang === 'expression'
        ? Math.max(0, ...referencedRefs(texts[q.ref] ?? q.text).map((r) => own.get(r) ?? 0))
        : (own.get(q.ref) ?? 0);
    if (ms > DEFAULT_INTERVAL_MS) scrapeMs[q.ref] = ms;
  }
  return { minMs, scrapeMs, bad };
}

/** A rule query's interval in ms as a panel's setting, in whole seconds, rounded up (the Go `StepIntervalText`). */
export function intervalText(ms: number): string {
  const s = Math.ceil(ms / 1000);
  if (s % 86_400 === 0) return `${String(s / 86_400)}d`;
  if (s % 3600 === 0) return `${String(s / 3600)}h`;
  return s % 60 === 0 ? `${String(s / 60)}m` : `${String(s)}s`;
}
