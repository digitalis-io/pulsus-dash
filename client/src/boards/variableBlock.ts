/**
 * What the variables of one panel text block (plan #289 §4.4): the hooks of the data panels read
 * it; a module of its own, so the text widget's chunk does not carry it.
 */
import { referencedVariables } from './variableRefs';

/** The block of one panel text. */
export interface VariableBlock {
  /** Referenced names with no value: waiting, failed, unset or unknown ("Set a value"). */
  readonly missing: readonly string[];
  /** The label of the first referenced variable whose selection is too large, or null. */
  readonly tooMany: string | null;
  /** A referenced variable's list is loading: the panel holds its idle key. */
  readonly loading: boolean;
  /**
   * The label of the first referenced variable whose All lists nothing (#888 A3f), itself or one that waits
   * for it; null: none. The callers look at the faults and `loading` first, so it never hides one.
   */
  readonly empty: string | null;
}

/** The state kinds of `resolveVariables` this module reads (no import: no cycle). */
interface StateLike {
  readonly kind: string;
  readonly on?: string;
  readonly wide?: number;
}

/**
 * The variables whose All is too long to send that the panel may take as every value of the label
 * (`usePanelRuns`, for all of its queries); `loading` until that is checked.
 */
export type WideAllowed = ReadonlySet<string> | 'loading';
const NONE_ALLOWED: ReadonlySet<string> = new Set();

/** The variable without a listed value that `name` is, or waits for; null when that isn't why it has none. */
function emptySource(name: string, states: ReadonlyMap<string, StateLike>): string | null {
  let at = name;
  // A variable waits for an earlier one only, so this ends.
  for (let s = states.get(at); s !== undefined; s = states.get(at)) {
    if (s.kind === 'empty') return at;
    if (s.kind !== 'waiting' || s.on === undefined || s.on === at) return null;
    at = s.on;
  }
  return null;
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
    const none = emptySource(name, states);
    if (kind === 'loading') loading = true;
    else if (kind === 'tooMany') tooMany ??= labelOf(name);
    else if (none !== null) empty ??= labelOf(none);
    else missing.push(name);
  }
  return { missing, tooMany, loading, empty };
}
