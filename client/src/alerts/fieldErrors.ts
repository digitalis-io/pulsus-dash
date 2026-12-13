/**
 * Where a rule field error is shown (#528 §4.4): the client's (`checkDraft`, `checkRuleSpec`) and
 * the server's `fields` share one map from a spec-relative JSON pointer to its target, which the
 * error summary focuses. Bound variables, filters, the fan-out and the whole spec have no target:
 * their errors are summary text only.
 */
import { hasAlertsMessage, ta } from './t';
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

const DETAIL: ReadonlySet<string> = new Set([
  'title',
  'ownerTeam',
  'interval',
  'for',
  'keepFiringFor',
  'severity',
  'noData',
  'error',
]);

/** A JSON pointer token, unescaped (RFC 6901). */
const unescape = (s: string): string => s.replace(/~1/g, '/').replace(/~0/g, '~');

const index = (s: string | undefined): number | null =>
  s !== undefined && /^(0|[1-9][0-9]*)$/.test(s) ? Number(s) : null;

/** The target of a spec-relative pointer, or null for summary text only. */
export function errorTarget(pointer: string, d: RuleDraft): ErrorTarget | null {
  const parts = pointer.split('/').slice(1).map(unescape);
  const [head, second] = parts;
  if (head === undefined || pointer === '') return null;
  if (parts.length === 1 && DETAIL.has(head)) return { kind: 'field', field: head as DetailField };
  switch (head) {
    case 'tenant':
      return { kind: 'tenant' };
    case 'queries': {
      const i = index(second);
      return i === null ? { kind: 'queries' } : { kind: 'query', index: i };
    }
    case 'condition': {
      if (second === undefined) return { kind: 'conditionCard' };
      // An SLO burn pair's cell (#684 §3.4): windows.<i>.<long|short|factor>; a repeated pair
      // points at its row, whose first cell is its long window.
      const i = index(parts[2]);
      if (second === 'windows' && i !== null) {
        const f = parts[3];
        const cell = f === 'short' || f === 'factor' ? f : 'long';
        return { kind: 'condition', field: `windows.${String(i)}.${cell}` };
      }
      return { kind: 'condition', field: second };
    }
    case 'labels':
    case 'annotations': {
      if (second === undefined) return { kind: 'rows', list: head };
      const at = /^@(0|[1-9][0-9]*)$/.exec(second);
      const row = at !== null ? Number(at[1]) : d[head].findIndex((r) => r.name === second);
      return row < 0 ? { kind: 'rows', list: head } : { kind: 'row', list: head, row };
    }
    case 'links': {
      const i = index(second);
      return i === null ? { kind: 'links' } : { kind: 'link', index: i };
    }
  }
  return null;
}

/** The text of an error key: `alerts.err.<key>`, else "This value is not valid (‹key›)". */
export function errorMessage(key: string): string {
  const id = `alerts.err.${key}`;
  return hasAlertsMessage(id) ? ta(id) : ta('alerts.err.fallback', { key });
}
