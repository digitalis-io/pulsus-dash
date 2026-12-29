/**
 * What the variables of one panel text block (plan #289 §4.4): the hooks of the data panels read
 * it; a module of its own, so the text widget's chunk does not carry it.
 */
import type { VarValue } from '../api/types';
import { referencedVariables } from './variableRefs';

/** The block of one panel text. */
export interface VariableBlock {
  /** Referenced names with no value: waiting, failed, unset or unknown ("Set a value"). */
  readonly missing: readonly string[];
  /** The label of the first referenced variable whose selection is too large, or null. */
  readonly tooMany: string | null;
  /** The label of the first referenced variable that only a newer version of the page knows, itself or one that waits for it. */
  readonly newer: string | null;
  /** The label of the first text variable whose text isn't a regular expression of its own, itself or one that waits for it. */
  readonly badPattern: string | null;
  /** A referenced variable's list is loading: the panel holds its idle key. */
  readonly loading: boolean;
  /**
   * The label of the first referenced variable whose All lists nothing (#888 A3f), itself or one that waits
   * for it; null: none. The callers look at the faults and `loading` first, so it never hides one.
   */
  readonly empty: string | null;
  /** The label of the listed All that makes the text longest, for a query that the server finds too long; null: none. */
  readonly longest: string | null;
}

/** The state kinds of `resolveVariables` this module reads (no import: no cycle). */
interface StateLike {
  readonly kind: string;
  readonly on?: string;
  readonly tooLong?: true;
  readonly newer?: true;
  readonly pattern?: string;
  readonly wide?: number;
  readonly selection?: { readonly all: true } | { readonly values: readonly string[] };
  readonly value?: VarValue;
}

/**
 * The variables whose All is too long to send that the panel may take as every value of the label
 * (`usePanelRuns`, for all of its queries); `loading` until that is checked.
 */
export type WideAllowed = ReadonlySet<string> | 'loading';
const NONE_ALLOWED: ReadonlySet<string> = new Set();

/**
 * Why `name` has no value when it isn't that somebody has to set one: the variable whose All lists nothing, or
 * whose list is too long for the query of one that waits for it, or that only a newer version of the page knows,
 * or whose text can't be sent.
 * Null for any other reason.
 */
export function listedCause(
  name: string,
  states: ReadonlyMap<string, StateLike>,
): { readonly name: string; readonly why: 'empty' | 'tooLong' | 'newer' | 'pattern' } | null {
  let at = name;
  // A variable waits for an earlier one only, so this ends.
  for (let s = states.get(at); s !== undefined; s = states.get(at)) {
    if (s.kind === 'empty') return { name: at, why: 'empty' };
    if (s.newer === true) return { name: at, why: 'newer' };
    if (s.pattern !== undefined) return { name: at, why: 'pattern' };
    if (s.kind !== 'waiting' || s.on === undefined || s.on === at) return null;
    at = s.on;
    if (s.tooLong === true) return { name: at, why: 'tooLong' };
  }
  return null;
}

/** The label of the listed All in `text` that takes the most of its request, or null: what makes a query too long. */
function longestList(
  text: string,
  states: ReadonlyMap<string, StateLike>,
  labelOf: (name: string) => string,
): string | null {
  let most = 0;
  let name: string | null = null;
  for (const n of referencedVariables(text)) {
    const s = states.get(n);
    if (s?.selection === undefined || !('all' in s.selection)) continue;
    const v = s.value;
    if (typeof v !== 'object' || !('values' in v)) continue;
    const size = v.values.reduce((sum, x) => sum + x.length + 1, 0);
    if (size > most) [most, name] = [size, n];
  }
  return name === null ? null : labelOf(name);
}

/**
 * The block of `text`'s references: a name without a state is missing unless `vars` holds it (a
 * run outside a board has values and no states). A too long All that isn't in `wide` is too many.
 */
export function variableBlock(
  text: string,
  vars: ReadonlyMap<string, unknown>,
  states: ReadonlyMap<string, StateLike>,
  labels: ReadonlyMap<string, string>,
  wide: WideAllowed = NONE_ALLOWED,
): VariableBlock {
  const missing: string[] = [];
  let tooMany: string | null = null;
  let loading = false;
  let empty: string | null = null;
  let newer: string | null = null;
  let badPattern: string | null = null;
  const labelOf = (name: string): string => labels.get(name) ?? name;
  for (const name of referencedVariables(text)) {
    const s = states.get(name);
    const kind = s?.kind ?? (vars.has(name) ? 'ready' : 'unset');
    if (kind === 'ready') {
      if (s?.wide === undefined) continue;
      if (wide === 'loading') loading = true;
      else if (!wide.has(name)) tooMany ??= labelOf(name);
      continue;
    }
    const cause = listedCause(name, states);
    if (kind === 'loading') loading = true;
    else if (kind === 'tooMany') tooMany ??= labelOf(name);
    else if (cause?.why === 'tooLong') tooMany ??= labelOf(cause.name);
    else if (cause?.why === 'newer') newer ??= labelOf(cause.name);
    else if (cause?.why === 'pattern') badPattern ??= labelOf(cause.name);
    else if (cause !== null) empty ??= labelOf(cause.name);
    else missing.push(name);
  }
  return {
    missing,
    tooMany,
    newer,
    badPattern,
    loading,
    empty,
    longest: longestList(text, states, labelOf),
  };
}
