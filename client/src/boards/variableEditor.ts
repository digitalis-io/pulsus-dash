/**
 * The Edit-mode variable editor's pure steps (#300; SRF-017). The problems are the client mirror
 * of the spec rules (`checkVariables`, `unit:board-spec`), one message key per field; a key
 * required by the kind and missing is reported at the variable and shown under its own field. A
 * move is refused when it would make a query use a later variable (the order rule). A kind change
 * keeps only the keys the kind takes. Defaults are written with the `$` escape: `$__all` is All, a
 * literal starting with `$` is stored with one more `$`.
 */
import type { BoardVariable, VariableKind } from '../api/types';
import { t } from '../i18n/t';
import { checkVariables } from './variablesSpec';

export type VariableField =
  | 'name'
  | 'label'
  | 'kind'
  | 'query'
  | 'values'
  | 'multi'
  | 'includeAll'
  | 'allValue'
  | 'allMode'
  | 'default'
  | 'sort'
  | 'refresh'
  | 'pattern';

const FIELDS: ReadonlySet<string> = new Set<VariableField>([
  'name',
  'label',
  'kind',
  'query',
  'values',
  'multi',
  'includeAll',
  'allValue',
  'allMode',
  'default',
  'sort',
  'refresh',
  'pattern',
]);
const isField = (s: string): s is VariableField => FIELDS.has(s);

export interface VariableProblems {
  /** A problem of the whole list (`board.variables.tooMany`), else null. */
  readonly list: string | null;
  /** Per variable, the first message key of each field that has one. */
  readonly fields: readonly ReadonlyMap<VariableField, string>[];
}

const POINTER = /^\/variables\/(\d+)(?:\/([A-Za-z]+))?$/;
const REQUIRED = /^board\.variable\.([A-Za-z]+)\.required$/;
const ALL = '$__all';
const MAX_NAME = 64;
const MAX_LABEL = 100;

/** The problems of `vs`, as a save would report them. */
export function variableProblems(vs: readonly BoardVariable[]): VariableProblems {
  const fields = vs.map(() => new Map<VariableField, string>());
  let list: string | null = null;
  const add = (pointer: string, key: string): void => {
    if (pointer === '/variables') {
      list ??= key;
      return;
    }
    const m = POINTER.exec(pointer);
    const at = m === null ? undefined : fields[Number(m[1])];
    if (m === null || at === undefined) return;
    // A missing key is reported at the variable: it shows under the field it names.
    const field = m[2] ?? REQUIRED.exec(key)?.[1] ?? 'name';
    if (isField(field) && !at.has(field)) at.set(field, key);
  };
  checkVariables(
    add,
    (pointer, s, rule) => {
      const key = s.includes('\u0000') ? 'board.string.nul' : rule(s);
      if (key !== null) add(pointer, key);
    },
    vs,
  );
  return { list, fields };
}

/** Whether any variable or the list has a problem. */
export function hasProblems(p: VariableProblems): boolean {
  return p.list !== null || p.fields.some((m) => m.size > 0);
}

const taken = (vs: readonly BoardVariable[], name: string): boolean =>
  vs.some((v) => v.name === name);

/** A new query variable named `var<n>` (the first free n), with every key its kind requires. */
export function newVariable(vs: readonly BoardVariable[]): BoardVariable {
  let n = 1;
  while (taken(vs, `var${String(n)}`)) n++;
  return withKind({ name: `var${String(n)}`, label: '', kind: 'query' }, 'query');
}

/** `vs` with a copy of variable `i` after it: `<name>_copy` (or `_copy2`…), `<label> (copy)`. */
export function duplicateVariable(vs: readonly BoardVariable[], i: number): BoardVariable[] {
  const v = vs[i];
  if (v === undefined) return [...vs];
  let name = '';
  for (let n = 1; name === '' || taken(vs, name); n++) {
    const suffix = n === 1 ? '_copy' : `_copy${String(n)}`;
    name = `${v.name.slice(0, MAX_NAME - suffix.length)}${suffix}`;
  }
  const label =
    v.label === ''
      ? ''
      : Array.from(t('panel.copyTitle', { title: v.label }))
          .slice(0, MAX_LABEL)
          .join('');
  return [...vs.slice(0, i + 1), { ...v, name, label }, ...vs.slice(i + 1)];
}

export type MoveResult = { readonly variables: BoardVariable[] } | { readonly refused: string };

/** The names whose query breaks the order rule. */
function orderBreaks(vs: readonly BoardVariable[]): Set<string> {
  const p = variableProblems(vs);
  const out = new Set<string>();
  vs.forEach((v, i) => {
    if (p.fields[i]?.get('query') === 'board.variable.query.order') out.add(v.name);
  });
  return out;
}

/**
 * `vs` with variable `from` moved to index `to`, or, when the move would make a query use a
 * later variable that it did not before, the name of the first such variable (nothing moves).
 */
export function moveVariable(vs: readonly BoardVariable[], from: number, to: number): MoveResult {
  const v = vs[from];
  if (v === undefined || to < 0 || to >= vs.length) return { variables: [...vs] };
  const rest = vs.filter((_, i) => i !== from);
  const next = [...rest.slice(0, to), v, ...rest.slice(to)];
  const before = orderBreaks(vs);
  for (const name of orderBreaks(next)) if (!before.has(name)) return { refused: name };
  return { variables: next };
}

/** `v` as a variable of `kind`, with the keys it requires and none it forbids. */
export function withKind(v: BoardVariable, kind: VariableKind): BoardVariable {
  const base = { name: v.name, label: v.label };
  const choice = {
    multi: v.multi ?? false,
    includeAll: v.includeAll ?? false,
    ...(v.allValue === undefined ? {} : { allValue: v.allValue }),
    ...(v.allMode === undefined ? {} : { allMode: v.allMode }),
    // A text is no value of a list.
    ...(v.default === undefined || v.kind === 'text' ? {} : { default: v.default }),
    sort: v.sort ?? 'none',
  };
  switch (kind) {
    case 'query':
      return {
        ...base,
        kind,
        query: v.query ?? { lang: 'promql', text: '' },
        ...choice,
        refresh: v.refresh ?? 'load',
      };
    case 'custom':
      return { ...base, kind, values: v.values ?? [], ...choice };
    case 'constant':
      return { ...base, kind, values: [v.values?.[0] ?? ''] };
    case 'text': {
      const first = v.default?.find((e) => e !== ALL);
      return {
        ...base,
        kind,
        ...(first === undefined ? {} : { default: [first] }),
        ...(v.pattern === undefined ? {} : { pattern: v.pattern }),
      };
    }
  }
}

/** `v` with `key` set, or removed when `value` is undefined. */
export function withKey<K extends keyof BoardVariable>(
  v: BoardVariable,
  key: K,
  value: BoardVariable[K] | undefined,
): BoardVariable {
  if (value !== undefined) return { ...v, [key]: value };
  // The kind-specific keys are optional; `name`, `label` and `kind` are never removed.
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== key)) as BoardVariable;
}

/** Several values on or off; off keeps the default's first entry. */
export function withMulti(v: BoardVariable, on: boolean): BoardVariable {
  const next = { ...v, multi: on };
  return on || v.default === undefined ? next : { ...next, default: v.default.slice(0, 1) };
}

/** All as the values in the list (which has no pattern of its own), or as a pattern. */
export function withAllListed(v: BoardVariable, on: boolean): BoardVariable {
  return on
    ? { ...withKey(v, 'allValue', undefined), allMode: 'listed' }
    : withKey(v, 'allMode', undefined);
}

/** All on or off; off drops the All value, what All means and All from the default. */
export function withIncludeAll(v: BoardVariable, on: boolean): BoardVariable {
  if (on) return { ...v, includeAll: true };
  const d = v.default?.filter((e) => e !== ALL);
  const next = withKey(
    withKey({ ...v, includeAll: false }, 'allValue', undefined),
    'allMode',
    undefined,
  );
  return withKey(next, 'default', d === undefined || d.length === 0 ? undefined : d);
}

/** A default as the form shows it: All, or the literal values. */
export interface DefaultChoice {
  readonly all: boolean;
  readonly values: readonly string[];
}

/** The default of `v`, decoded (`$__all` is All; `$x` is the literal `x`). */
export function decodeDefault(v: BoardVariable): DefaultChoice {
  const d = v.default ?? [];
  return {
    all: d.includes(ALL),
    values: d.filter((e) => e !== ALL).map((e) => (e.startsWith('$') ? e.slice(1) : e)),
  };
}

/** The stored default of a choice, or undefined for none (the first listed value). */
export function encodeDefault(c: DefaultChoice): string[] | undefined {
  if (c.all) return [ALL];
  if (c.values.length === 0) return undefined;
  return c.values.map((v) => (v.startsWith('$') ? `$${v}` : v));
}

/** The entries of a one-per-line field: every non-empty line, as typed. */
export function linesOf(text: string): string[] {
  return text.split('\n').filter((l) => l !== '');
}
