/** The Edit-mode variable editor's pure steps (#300): stubs. */
import type { BoardVariable, VariableKind } from '../api/types';

export type VariableField =
  | 'name'
  | 'label'
  | 'kind'
  | 'query'
  | 'values'
  | 'multi'
  | 'includeAll'
  | 'allValue'
  | 'default'
  | 'sort'
  | 'refresh';

export interface VariableProblems {
  readonly list: string | null;
  readonly fields: readonly ReadonlyMap<VariableField, string>[];
}

export interface DefaultChoice {
  readonly all: boolean;
  readonly values: readonly string[];
}

export type MoveResult = { readonly variables: BoardVariable[] } | { readonly refused: string };

export function variableProblems(vs: readonly BoardVariable[]): VariableProblems {
  return { list: null, fields: vs.map(() => new Map()) };
}
export function newVariable(_vs: readonly BoardVariable[]): BoardVariable {
  return { name: '', label: '', kind: 'query' };
}
export function duplicateVariable(vs: readonly BoardVariable[], _i: number): BoardVariable[] {
  return [...vs];
}
export function moveVariable(vs: readonly BoardVariable[], _from: number, _to: number): MoveResult {
  return { variables: [...vs] };
}
export function withKind(v: BoardVariable, _kind: VariableKind): BoardVariable {
  return v;
}
export function withMulti(v: BoardVariable, _on: boolean): BoardVariable {
  return v;
}
export function withIncludeAll(v: BoardVariable, _on: boolean): BoardVariable {
  return v;
}
export function decodeDefault(_v: BoardVariable): DefaultChoice {
  return { all: false, values: [] };
}
export function encodeDefault(_c: DefaultChoice): string[] | undefined {
  return [];
}
export function linesOf(_text: string): string[] {
  return [];
}
