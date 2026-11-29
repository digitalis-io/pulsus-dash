/** Structured log lines (T26-006, T26-007): stub. */
export type JsonNode =
  | { readonly kind: 'object'; readonly entries: readonly { key: string; value: JsonNode }[] }
  | { readonly kind: 'array'; readonly items: readonly JsonNode[] }
  | { readonly kind: 'string'; readonly text: string }
  | { readonly kind: 'number' | 'literal'; readonly raw: string };
export type Structured =
  | { readonly kind: 'json'; readonly root: JsonNode }
  | { readonly kind: 'logfmt'; readonly pairs: readonly { key: string; value: string }[] }
  | { readonly kind: 'plain'; readonly reason: 'plain' | 'invalid' | 'tooDeep' | 'tooLong' };
export interface TreeRow {
  readonly path: string;
  readonly depth: number;
  readonly key: string;
  readonly value: string;
  readonly container: 'object' | 'array' | null;
  readonly open: boolean;
  readonly more: number;
}
export const JSON_MAX_UNITS = 65_536;
export const JSON_MAX_DEPTH = 64;
export const TREE_ROWS = 100;
export const TREE_PAGE = 200;
export const EXPAND_MAX = 50;
export const STRUCT_CACHE = 1024;

export function structure(_line: string): Structured {
  return { kind: 'plain', reason: 'plain' };
}

export function treeRows(
  _s: Structured,
  _open: ReadonlySet<string>,
  _shown: ReadonlyMap<string, number>,
): TreeRow[] {
  return [];
}

export function structOf(_pager: object, _ord: number, line: string): Structured {
  return structure(line);
}
