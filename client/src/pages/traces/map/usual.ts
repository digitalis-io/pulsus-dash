/** What told the steps of each tenant's requests best apart the last time: a visit begins with it instead of waiting for it. */
import type { TraceAttribute } from '../../../api/traces';
import { attributeText } from '../../../api/traces';
import { safeStorage } from '../../../theme/theme';
import { isAttribute, readField } from '../../../traces/query/field';

const KEY = 'pulsus-dash.mapSplits';
/** Tenants, the last ones. */
const MOST = 20;

/** Pairs of tenant and attribute; anything else that stands there is nothing. */
function kept(): (readonly [string, string])[] {
  try {
    const all: unknown = JSON.parse(safeStorage()?.getItem(KEY) ?? '[]');
    return (Array.isArray(all) ? (all as unknown[]) : []).flatMap((x) => {
      const [tenant, by] = Array.isArray(x) ? (x as unknown[]) : [];
      return typeof tenant === 'string' && typeof by === 'string' ? [[tenant, by] as const] : [];
    });
  } catch {
    return [];
  }
}

export function usualSplit(tenant: string): TraceAttribute | null {
  const f = readField(kept().find(([t]) => t === tenant)?.[1] ?? '');
  return f !== null && isAttribute(f) ? f : null;
}

export function keepUsual(tenant: string, by: TraceAttribute): void {
  const others = kept().filter(([t]) => t !== tenant);
  try {
    safeStorage()?.setItem(
      KEY,
      JSON.stringify([[tenant, attributeText(by)], ...others].slice(0, MOST)),
    );
  } catch {
    // Blocked: the next visit finds it out again.
  }
}
