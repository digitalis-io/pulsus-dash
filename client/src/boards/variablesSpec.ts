/**
 * Board spec v9's variables on the client (plan #289 §3.1, §3.2): the rules of the server's
 * `spec/variables.go`, in its order and pointer format (`unit:board-spec`, TS = Go).
 */
import type { BoardVariable } from '../api/types';
import { listed } from './listed';
import { parseVariableQuery } from './variableQuery';
import { referencedVariables, VARIABLE_NAME } from './variableRefs';

/**
 * A multi default's decoded values, as a JSON array, are at most this many bytes
 * (`vars.MaxSelectionBytes`; here, not from `resolveVariables`, to keep the initial chunk lean).
 */
const MAX_SELECTION_BYTES = 65_536;
const selectionBytes = (vs: readonly string[]): number =>
  new TextEncoder().encode(JSON.stringify(vs)).length;

export const MAX_VARIABLES = 32;
const MAX_LABEL = 100;
const MAX_VALUES = 200;
const MAX_VALUE = 200;
const MAX_QUERY_BYTES = 4096;
const MAX_ALL_BYTES = 4096;
const ALL = '$__all';
const KINDS = ['query', 'custom', 'constant', 'text'];
/** Whether this version of the page knows a variable of `kind`: a newer server may have accepted others. */
export const isVariableKind = (kind: string): boolean => KINDS.includes(kind);
/** The same of the language of a variable's query. */
export const isVariableLang = (lang: string): boolean => LANGS.includes(lang);
const SORTS = ['none', 'alphaAsc', 'alphaDesc', 'numAsc', 'numDesc'];
const REFRESH = ['load', 'timeChange'];
const LANGS = ['promql', 'logql'];
const ALL_MODES = ['listed'];
/** The functions of a variable's query (`variableQuery.ts`). */
const QUERY_FUNCTIONS = ['label_values'];

const encoder = new TextEncoder();
const runes = (s: string): number => Array.from(s).length;
const bytes = (s: string): number => encoder.encode(s).length;
const nul = (s: string): boolean => s.includes('\u0000');

/** 1 to 200 entries, each 1 to 200 code points, no NUL. */
function listValid(es: readonly string[]): boolean {
  return (
    es.length >= 1 &&
    es.length <= MAX_VALUES &&
    es.every((e) => runes(e) >= 1 && runes(e) <= MAX_VALUE && !nul(e))
  );
}

type Add = (pointer: string, key: string) => void;
type Str = (pointer: string, s: string, rule: (s: string) => string | null) => void;

type OptionalKey =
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

const RULES: Readonly<
  Record<
    string,
    { readonly required: readonly OptionalKey[]; readonly forbidden: readonly OptionalKey[] }
  >
> = {
  query: {
    required: ['query', 'multi', 'includeAll', 'sort', 'refresh'],
    forbidden: ['values', 'pattern'],
  },
  custom: {
    required: ['values', 'multi', 'includeAll', 'sort'],
    forbidden: ['query', 'refresh', 'pattern'],
  },
  constant: {
    required: ['values'],
    forbidden: [
      'query',
      'multi',
      'includeAll',
      'allValue',
      'allMode',
      'default',
      'sort',
      'refresh',
      'pattern',
    ],
  },
  text: {
    required: [],
    forbidden: ['query', 'values', 'multi', 'includeAll', 'allValue', 'allMode', 'sort', 'refresh'],
  },
};

/** The default of a text variable (board spec v46): one text, of 1 to 200 code points without the `$` that is doubled. */
function textDefault(d: readonly string[]): boolean {
  const e = d[0] ?? '';
  const v = e.startsWith('$') ? e.slice(1) : e;
  return d.length === 1 && e !== ALL && runes(v) >= 1 && runes(v) <= MAX_VALUE && !nul(v);
}

function checkDefault(add: Add, p: string, x: BoardVariable): void {
  const invalid = (): void => {
    add(`${p}/default`, 'board.variable.default.invalid');
  };
  const d = x.default ?? [];
  if (!listValid(d)) {
    invalid();
    return;
  }
  const decoded: string[] = [];
  let all = false;
  for (const e of d) {
    if (e === ALL) {
      if (all || x.includeAll !== true) {
        invalid();
        return;
      }
      all = true;
      continue;
    }
    const v = e.startsWith('$') ? e.slice(1) : e;
    if (v === '' || decoded.includes(v) || (x.kind === 'custom' && !(x.values ?? []).includes(v))) {
      invalid();
      return;
    }
    decoded.push(v);
  }
  if ((all && decoded.length > 0) || (x.multi !== true && d.length > 1)) {
    invalid();
    return;
  }
  if (x.multi === true && selectionBytes(decoded) > MAX_SELECTION_BYTES) {
    add(`${p}/default`, 'board.variable.default.tooLarge');
  }
}

function checkVariable(
  add: Add,
  str: Str,
  p: string,
  x: BoardVariable,
  earlier: readonly BoardVariable[],
  later: readonly BoardVariable[],
): void {
  if (!VARIABLE_NAME.test(x.name) || x.name.startsWith('__')) {
    add(`${p}/name`, 'board.variable.name.invalid');
  } else if (earlier.some((e) => e.name === x.name)) {
    add(`${p}/name`, 'board.variable.name.duplicate');
  }
  str(`${p}/label`, x.label, (s) => (runes(s) > MAX_LABEL ? 'board.variable.label.tooLong' : null));
  const rules = RULES[x.kind];
  if (!listed(KINDS, x.kind) || rules === undefined) {
    add(`${p}/kind`, 'board.variable.kind.invalid');
    return;
  }
  const present = (k: OptionalKey): boolean => x[k] !== undefined;
  for (const k of rules.required) if (!present(k)) add(p, `board.variable.${k}.required`);
  for (const k of rules.forbidden)
    if (present(k)) add(`${p}/${k}`, `board.variable.${k}.forbidden`);
  if (x.kind === 'text') {
    if (x.default !== undefined && !textDefault(x.default))
      add(`${p}/default`, 'board.variable.default.invalid');
    return;
  }
  const constant = x.kind === 'constant';
  if (x.allValue !== undefined && !constant) {
    if (x.includeAll !== true) add(`${p}/allValue`, 'board.variable.allValue.forbidden');
    else if (x.allValue === '' || bytes(x.allValue) > MAX_ALL_BYTES || nul(x.allValue)) {
      add(`${p}/allValue`, 'board.variable.allValue.invalid');
    }
  }
  if (x.allMode !== undefined && !constant) {
    if (x.includeAll !== true) add(`${p}/allMode`, 'board.variable.allMode.forbidden');
    // The type has one value; the board may come from a file.
    else if (!listed(ALL_MODES, x.allMode)) add(`${p}/allMode`, 'board.variable.allMode.invalid');
    else if (x.allValue !== undefined) add(`${p}/allMode`, 'board.variable.allMode.conflict');
  }
  if (x.values !== undefined && x.kind !== 'query') {
    const vs = x.values;
    const dup = vs.some((e, i) => vs.slice(0, i).includes(e));
    if (!listValid(vs) || dup || (constant && vs.length !== 1)) {
      add(`${p}/values`, 'board.variable.values.invalid');
    }
  }
  if (x.query !== undefined && x.kind === 'query') {
    const q = x.query;
    if (
      !listed(LANGS, q.lang) ||
      bytes(q.text) > MAX_QUERY_BYTES ||
      nul(q.text) ||
      parseVariableQuery(q.lang, q.text) === null
    ) {
      // Another function is a newer version's too.
      const call = /^\s*(\w+)\s*\(/.exec(q.text)?.[1];
      if (call !== undefined) listed(QUERY_FUNCTIONS, call);
      add(`${p}/query`, 'board.variable.query.invalid');
    } else if (
      referencedVariables(q.text).some((n) => n === x.name || later.some((l) => l.name === n))
    ) {
      add(`${p}/query`, 'board.variable.query.order');
    }
  }
  if (x.sort !== undefined && !constant && !listed(SORTS, x.sort)) {
    add(`${p}/sort`, 'board.variable.sort.invalid');
  }
  if (x.refresh !== undefined && x.kind === 'query' && !listed(REFRESH, x.refresh)) {
    add(`${p}/refresh`, 'board.variable.refresh.invalid');
  }
  if (x.default !== undefined && !constant) checkDefault(add, p, x);
}

/** The variables' rules (`validate.go` `variables`): the count, then each variable in order. */
export function checkVariables(add: Add, str: Str, vs: readonly BoardVariable[]): void {
  if (vs.length > MAX_VARIABLES) {
    add('/variables', 'board.variables.tooMany');
    return;
  }
  vs.forEach((x, i) => {
    checkVariable(add, str, `/variables/${String(i)}`, x, vs.slice(0, i), vs.slice(i + 1));
  });
}
