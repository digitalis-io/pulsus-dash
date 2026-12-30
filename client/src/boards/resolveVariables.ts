/**
 * Board variable resolution (plan #289 §4.2, SRF-017): each defined variable's state from its
 * definition, the address and its value list, in spec order; pure. The address is over the saved
 * default, the default over the first listed value; All is sent as its regex and never expanded;
 * a selection over 200 values or 65 536 bytes is sent by no request.
 *
 * With `allMode: 'listed'` (#888 A3f) All is the values that the list holds. A list that can't be sent
 * (cut by the server, or over the same bounds) is `wide`: every value of the label, `.+`, and only where
 * a use of the variable allows it (`WideCheck`). An empty list is `empty`: nothing is sent.
 *
 * A text variable (spec v46) has its text at once, the empty one too: from the address, else its default, else ''.
 */
import type { BoardVariable, QueryLang, VariableSort, VarValue } from '../api/types';
import { t } from '../i18n/t';
import { decodeValue } from '../state/boardParams';
import { cleanText, patternProblem, textValue, type PatternProblem } from './textValue';
import { referencedVariables, VARIABLE_REF } from './variableRefs';
import { isVariableKind, isVariableLang } from './variablesSpec';

/** The values a variable has selected: All, or literals in order. */
export type Selection = { readonly all: true } | { readonly values: readonly string[] };

export type VarState =
  | {
      readonly kind: 'ready';
      readonly value: VarValue;
      readonly display: string;
      readonly selection: Selection;
      /**
       * A listed All that is too long to send: `value` is `.+`, for a use that `WideCheck` allows alone. How
       * many values are listed, 0 when the server cut a short list.
       */
      readonly wide?: number;
      /** A text variable's (spec v46): its text is matched as written, or is a regular expression. */
      readonly text?: 'plain' | 'pattern';
    }
  /** `selection`: a listed All, known before its values are. */
  | { readonly kind: 'loading'; readonly selection?: Selection }
  /** A listed All whose list has no value. */
  | { readonly kind: 'empty'; readonly selection: Selection }
  /** `tooLong`: All of `on` is too long a list for this variable's query, which can't take every value. */
  | { readonly kind: 'waiting'; readonly on: string; readonly tooLong?: true }
  /** `newer`: only a newer version of the page knows its kind, or what it asks for: no value and no Retry. */
  | {
      readonly kind: 'failed';
      readonly error: unknown;
      readonly newer?: true;
      /** The text of a text variable, in `selection`, isn't a regular expression of its own: it is not sent. */
      readonly pattern?: PatternProblem;
      readonly selection?: Selection;
    }
  | { readonly kind: 'tooMany'; readonly selection: Selection }
  | { readonly kind: 'unset' };

/** Whether every use of a variable in a text may be `.+` for a list too long to send (`wideUses.ts`). */
export type WideCheck = (lang: QueryLang, text: string, name: string) => boolean;
/** The check, or why it isn't there: nothing is sent while it loads, and `.+` never without it. */
export type WideUses = WideCheck | 'loading' | 'failed';

/** A query variable's value list (`useVariableLists`). */
export type VariableList =
  | { readonly status: 'loading' }
  | { readonly status: 'failed'; readonly error: unknown }
  | {
      readonly status: 'ready';
      readonly values: readonly string[];
      readonly truncated: boolean;
      /** The variables that its query took as every value of the label: their All was too long for it. */
      readonly every?: readonly string[];
    };

export const MAX_SELECTION_VALUES = 200;
export const MAX_SELECTION_BYTES = 65_536;

const encoder = new TextEncoder();

/** UTF-8 bytes of `values` as a JSON array (the server's `vars.SelectionBytes`). */
export function selectionBytes(values: readonly string[]): number {
  return encoder.encode(JSON.stringify(values)).length;
}

/** Whether a selection of `values` can be sent (at most 200 values and 65 536 bytes). */
export function fitsSelection(values: readonly string[]): boolean {
  return values.length <= MAX_SELECTION_VALUES && selectionBytes(values) <= MAX_SELECTION_BYTES;
}

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * `values` in the variable's order: `alpha*` by UTF-16 code units; `num*` by `Number()`, with
 * the values that are not numbers last in code-unit order; `none` (or absent) as served.
 */
export function sortValues(values: readonly string[], sort: VariableSort | undefined): string[] {
  const out = [...values];
  switch (sort) {
    case 'alphaAsc':
      return out.sort(byCodeUnits);
    case 'alphaDesc':
      return out.sort((a, b) => byCodeUnits(b, a));
    case 'numAsc':
    case 'numDesc': {
      const sign = sort === 'numAsc' ? 1 : -1;
      const num = (s: string): number | null => {
        const n = Number(s);
        return s.trim() === '' || Number.isNaN(n) ? null : n;
      };
      return out.sort((a, b) => {
        const x = num(a);
        const y = num(b);
        if (x !== null && y !== null) return x === y ? byCodeUnits(a, b) : sign * (x - y);
        if (x !== null) return -1;
        if (y !== null) return 1;
        return byCodeUnits(a, b);
      });
    }
    default:
      return out;
  }
}

/** A selection as the chip shows it: the value, `first +N` or "All". */
export function displayOf(s: Selection): string {
  if ('all' in s) return t('variables.all');
  const [first, ...rest] = s.values;
  return rest.length === 0 ? (first ?? '') : `${first ?? ''} +${String(rest.length)}`;
}

/** Every value of a label: what stands for a listed All that is too long to send. */
export const EVERY_VALUE = '.+';

/** A variable's All regex: `allValue`, or `.*`. */
export const allValueOf = (def: BoardVariable): string => def.allValue ?? '.*';

/**
 * The selection of `raw` (address or default values, encoded): All when `$__all` is among them and
 * the variable includes All (a token without `includeAll` is dropped), else the literals; null when
 * none is left.
 */
function selectionOf(def: BoardVariable, raw: readonly string[] | undefined): Selection | null {
  if (raw === undefined || raw.length === 0) return null;
  const literals: string[] = [];
  let all = false;
  for (const r of raw) {
    const d = decodeValue(r);
    if ('all' in d) all = all || def.includeAll === true;
    else if (!literals.includes(d.value)) literals.push(d.value);
  }
  if (all) return { all: true };
  if (literals.length === 0) return null;
  return { values: def.multi === true ? literals : literals.slice(0, 1) };
}

const isListed = (def: BoardVariable, s: Selection | null): boolean =>
  s !== null && 'all' in s && def.allMode === 'listed';

/**
 * Whether `def`'s selection needs its fetched value list (#649): a query variable with no
 * selection from the address (`raw`) or its saved default, which takes its first listed value, or
 * with All as the listed values. Any other All is sent as its regex (`allValue`, else `.*`).
 */
export function selectionNeedsList(
  def: BoardVariable,
  raw: readonly string[] | undefined,
): boolean {
  if (def.kind !== 'query') return false;
  const chosen = selectionOf(def, raw) ?? selectionOf(def, def.default);
  return chosen === null || isListed(def, chosen);
}

/** The list of a custom variable: its values in its order. */
export function customList(def: BoardVariable): VariableList {
  return { status: 'ready', values: sortValues(def.values ?? [], def.sort), truncated: false };
}

/**
 * What the values and the text of a metric list's query may take of its URL, encoded: that route takes no
 * POST, and servers and proxies commonly refuse a request line over 8 KiB. The rest is for the address, the
 * times and the filters that the server adds.
 */
export const MAX_LIST_QUERY_BYTES = 7168;

/** The encoded size of `text` with `values` written as the server writes them in a `=~` matcher. */
export function listQueryBytes(text: string, values: ReadonlyMap<string, VarValue>): number {
  const full = text.replace(VARIABLE_REF, (ref: string, braced?: string, bare?: string) => {
    const v = values.get(braced ?? bare ?? '');
    if (v === undefined || typeof v === 'string') return v ?? ref;
    if ('all' in v) return v.all;
    const quoted = v.values.map((x) => x.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&'));
    return `(?-i:(?:${quoted.join('|')}))`.replace(/["\\]/g, '\\$&');
  });
  // Every byte but the unreserved ones is three.
  let n = 0;
  for (const b of encoder.encode(full)) n += UNRESERVED.test(String.fromCharCode(b)) ? 1 : 3;
  return n;
}
const UNRESERVED = /[A-Za-z0-9\-._~]/;

const NO_LISTS: ReadonlySet<string> = new Set();

/** The listed Alls that make a metric list's query too long: the one that takes the most of it first, until it fits. */
function tooLongLists(
  text: string,
  values: ReadonlyMap<string, VarValue>,
  names: readonly string[],
  earlier: ReadonlyMap<string, VarState>,
): ReadonlySet<string> {
  const lists = names.filter((n) => holdsList(earlier.get(n)));
  if (lists.length === 0) return NO_LISTS;
  const now = new Map(values);
  const out = new Set<string>();
  let size = listQueryBytes(text, now);
  while (size > MAX_LIST_QUERY_BYTES && out.size < lists.length) {
    // The size without each of those left: its values count as often as the query has them.
    const rest = lists
      .filter((n) => !out.has(n))
      .map((n) => ({ n, size: listQueryBytes(text, new Map(now).set(n, { all: EVERY_VALUE })) }));
    const most = rest.reduce((a, b) => (b.size < a.size ? b : a));
    now.set(most.n, { all: EVERY_VALUE });
    out.add(most.n);
    size = most.size;
  }
  return out;
}

/** What a query variable's list request needs of the earlier variables (step 0 of §4.2). */
export interface ListInputs {
  /** Why it can't be sent yet; null: it can. */
  readonly block: VarState | null;
  /** The values that it sends. */
  readonly vars: ReadonlyMap<string, VarValue>;
  /** The variables whose listed All is too long for it, which it takes, or would take, as every value of the label. */
  readonly every: readonly string[];
}

/**
 * Step 0 of §4.2: a query variable waits for the first earlier variable its query references that
 * is waiting, failed, too large or unset, and loads while one is loading. A listed All that is too long,
 * for any request or for this one, is every value of the label where the query allows it, and blocks
 * where it doesn't. One that lists nothing blocks last, so it never hides a fault.
 */
export function listInputs(
  def: BoardVariable,
  earlier: ReadonlyMap<string, VarState>,
  wide: WideUses = 'failed',
): ListInputs {
  const vars = new Map<string, VarValue>();
  const every: string[] = [];
  const blocked = (block: VarState | null): ListInputs => ({ block, vars, every });
  if (def.kind !== 'query') return blocked(null);
  const { lang, text } = def.query ?? { lang: 'promql' as const, text: '' };
  const names = referencedVariables(text).filter((n) => n !== def.name && earlier.has(n));
  const values = new Map<string, VarValue>();
  for (const n of names) {
    const s = earlier.get(n);
    if (s?.kind === 'ready') values.set(n, s.value);
  }
  const long = lang === 'promql' ? tooLongLists(text, values, names, earlier) : NO_LISTS;
  let loading = false;
  let empty: VarState | null = null;
  for (const n of names) {
    const s = earlier.get(n);
    switch (s?.kind) {
      case 'waiting':
      case 'failed':
      case 'tooMany':
      case 'unset':
        return blocked({ kind: 'waiting', on: n });
      case 'loading':
        loading = true;
        break;
      case 'empty':
        empty ??= { kind: 'waiting', on: n };
        break;
      case 'ready':
        if (s.wide === undefined && !long.has(n)) {
          vars.set(n, s.value);
          break;
        }
        every.push(n);
        vars.set(n, { all: EVERY_VALUE });
        if (wide === 'loading') loading = true;
        else if (wide === 'failed' || !wide(lang, text, n))
          return blocked({ kind: 'waiting', on: n, tooLong: true });
        break;
      default:
    }
  }
  return blocked(loading ? { kind: 'loading' } : empty);
}

/** Whether `s` is an All that is sent as the values it lists. */
const holdsList = (s: VarState | undefined): boolean =>
  s?.kind === 'ready' && 'all' in s.selection && typeof s.value !== 'string' && 'values' in s.value;

const listedStates = new WeakMap<VariableList, VarState>();

/** All as the values of `l`, in code-unit order: the same values in another order are the same request. */
function listedAll(l: Extract<VariableList, { status: 'ready' }>): VarState {
  const known = listedStates.get(l);
  if (known !== undefined) return known;
  const selection: Selection = { all: true };
  const values = [...l.values].sort(byCodeUnits);
  const ready = { kind: 'ready', display: displayOf(selection), selection } as const;
  const n = values.length;
  const s: VarState =
    l.truncated || !fitsSelection(values)
      ? {
          ...ready,
          value: { all: EVERY_VALUE },
          wide: l.truncated && n <= MAX_SELECTION_VALUES ? 0 : n,
        }
      : n === 0
        ? { kind: 'empty', selection }
        : { ...ready, value: { values } };
  listedStates.set(l, s);
  return s;
}

const NEWER: VarState = Object.freeze({ kind: 'failed', error: null, newer: true });

/** A text variable's state. All in the address says nothing to it. */
function textState(def: BoardVariable, raw: readonly string[] | undefined): VarState {
  const typed = [...(raw ?? []), ...(def.default ?? [])]
    .map(decodeValue)
    .find((d) => !('all' in d));
  const text = cleanText(typed !== undefined && 'value' in typed ? typed.value : '');
  const pattern = def.pattern === true;
  const selection: Selection = { values: [text] };
  const value = textValue(text, pattern);
  if (value === null)
    return {
      kind: 'failed',
      error: null,
      pattern: patternProblem(text) ?? 'unsupported',
      selection,
    };
  return {
    kind: 'ready',
    value,
    display: text,
    selection,
    text: pattern ? 'pattern' : 'plain',
  };
}

function resolveOne(
  def: BoardVariable,
  earlier: ReadonlyMap<string, VarState>,
  address: ReadonlyMap<string, readonly string[]>,
  list: VariableList | undefined,
  wide: WideUses,
): VarState {
  // Before the address and the default: nobody here knows what they mean for it.
  if (!isVariableKind(def.kind)) return NEWER;
  if (def.kind === 'text') return textState(def, address.get(def.name));
  if (def.kind === 'constant') {
    const v = def.values?.[0] ?? '';
    return ready({ values: [v] }, def);
  }
  // Step 1: the address over the saved default, else the first listed value.
  const chosen = selectionOf(def, address.get(def.name)) ?? selectionOf(def, def.default);
  // Step 0: a dependency that is waiting, failed, too large or unset blocks; one whose list is
  // still loading blocks only a variable that needs its own list (#649): a chosen selection does
  // not depend on any list, so the panels that send it do not wait for one.
  const blocked = listInputs(def, earlier, wide).block;
  const listed = isListed(def, chosen);
  const loading: VarState = listed
    ? { kind: 'loading', selection: { all: true } }
    : { kind: 'loading' };
  if (blocked !== null && blocked.kind !== 'loading') return blocked;
  // What All means, or the language of its list: a kind that is known, but not what it asks for.
  if (chosen !== null && 'all' in chosen && def.allMode !== undefined && !listed) return NEWER;
  if (chosen !== null && !listed) return ready(chosen, def);
  if (def.query !== undefined && !isVariableLang(def.query.lang)) return NEWER;
  if (blocked !== null) return loading;
  const l = def.kind === 'custom' ? customList(def) : list;
  if (l === undefined || l.status === 'loading') return loading;
  if (l.status === 'failed') return { kind: 'failed', error: l.error };
  if (listed) return listedAll(l);
  const first = def.kind === 'custom' ? l.values[0] : sortValues(l.values, def.sort)[0];
  return first === undefined ? { kind: 'unset' } : ready({ values: [first] }, def);
}

/** Steps 2 and 3: All as its regex, the literals as a VarMulti within the cap. */
function ready(s: Selection, def: BoardVariable): VarState {
  if ('all' in s) {
    return { kind: 'ready', value: { all: allValueOf(def) }, display: displayOf(s), selection: s };
  }
  if (!fitsSelection(s.values)) return { kind: 'tooMany', selection: s };
  return { kind: 'ready', value: { values: s.values }, display: displayOf(s), selection: s };
}

/**
 * Every variable's state, in spec order, then each name in `legacy` (referenced, not defined): the
 * first raw address value as a plain string, else unset. `wide` checks a variable's query that
 * uses a listed All which is too long to send.
 */
export function resolveVariables(
  defs: readonly BoardVariable[],
  address: ReadonlyMap<string, readonly string[]>,
  lists: ReadonlyMap<string, VariableList>,
  legacy: readonly string[] = [],
  wide: WideUses = 'failed',
): Map<string, VarState> {
  // The names the board does not define first: a variable query may reference them.
  const defined = new Set(defs.map((d) => d.name));
  const out = new Map<string, VarState>();
  for (const name of legacy) {
    if (defined.has(name)) continue;
    const v = address.get(name)?.[0];
    out.set(
      name,
      v === undefined
        ? { kind: 'unset' }
        : { kind: 'ready', value: v, display: v, selection: { values: [v] } },
    );
  }
  for (const def of defs)
    out.set(def.name, resolveOne(def, out, address, lists.get(def.name), wide));
  return out;
}
