/** Where a rule field error is shown (#528 §4.4): a stub until the editor lands. */
import type { RuleDraft } from './draft';

export type DetailField =
  'title' | 'ownerTeam' | 'interval' | 'for' | 'keepFiringFor' | 'severity' | 'noData' | 'error';

export type ErrorTarget =
  | { readonly kind: 'field'; readonly field: DetailField }
  | { readonly kind: 'tenant' }
  | { readonly kind: 'query'; readonly index: number }
  | { readonly kind: 'queries' }
  | { readonly kind: 'condition'; readonly field: string }
  | { readonly kind: 'conditionCard' }
  | { readonly kind: 'row'; readonly list: 'labels' | 'annotations'; readonly row: number }
  | { readonly kind: 'rows'; readonly list: 'labels' | 'annotations' }
  | { readonly kind: 'link'; readonly index: number }
  | { readonly kind: 'links' };

export function errorTarget(pointer: string, d: RuleDraft): ErrorTarget | null {
  void pointer;
  void d;
  return null;
}

export function errorMessage(key: string): string {
  return key;
}
