/** What a silence covers. The shapes only: the tests beside it fail until it is written. */
import type { SilenceRef, SilenceScope } from '../../api/silences';

export interface Target {
  readonly rule: { readonly uid: string; readonly title: string };
  readonly instance?: string;
  readonly labels: Readonly<Record<string, string>>;
}
export const ALL: SilenceScope = { everything: true };
export const RULE_LINE = '';
export const SELF_LINE = '=';
const none = (..._: readonly unknown[]): SilenceScope => ({});
export const choose = none;
export const chooseStart = none;
export const removeToken = none;
export const turn = none;
export const scopeOfTicks = none;
export const isEmpty = (_: SilenceScope): boolean => false;
export const linesOf = (_: Target): string[] => [];
export const namesOf = (_: readonly SilenceRef[]): ReadonlyMap<string, string> => new Map();
export const tokensOf = (..._: readonly unknown[]): unknown[] => [];
