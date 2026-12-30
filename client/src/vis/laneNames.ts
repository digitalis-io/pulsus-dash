/**
 * The 3D lane labels' names (owner decision 2026-11-30, T27 §4.3): each lane is named as the 2D
 * legend names its series (the panel's legend format, or a query's own legend name, #204). Without
 * one, by the shortest set of label values that tells the lanes apart: labels equal on every lane
 * are dropped, the fewest labels that keep the names unique are kept (the most varied first), and
 * each kept label's values lose their port, a host name's domain and the prefix and suffix every
 * lane shares, joined with " · " (each step only while the lanes stay apart). A lone lane, or lanes no labels tell apart, keep their full label sets.
 */
import type { FrameData, Labels } from '../data/frames';
import { shownSeriesName, type SeriesNames } from './legendFormat';

/** Splits a value into tokens and the separators between them: [t0, s0, t1, …, tn]. */
const SPLIT = /([-._/:])/;
const NUMERIC = /^\d+$/;
const PORT = /:\d+$/;
/** A host name: a letter first, a dot, then a letter (an address has only digits). */
const HOST = /^[A-Za-z][^.]*\.[A-Za-z]/;
/** An IPv4 address: kept whole. */
const ADDRESS = /^\d+(\.\d+){3}$/;

/** A host name's first part (`web-a.cell-7.zone` → `web-a`); other values unchanged. */
const shortHost = (v: string): string => (HOST.test(v) ? (v.split('.')[0] ?? v) : v);

/** Each host name shortened unless its short form is another value's too (then kept whole). */
function shortHosts(values: readonly string[]): string[] {
  const short = values.map(shortHost);
  const seen = new Map<string, number>();
  for (const v of short) seen.set(v, (seen.get(v) ?? 0) + 1);
  return values.map((v, i) => {
    const s = short[i] ?? v;
    return seen.get(s) === 1 ? s : v;
  });
}

const unique = (xs: readonly string[]): boolean => new Set(xs).size === xs.length;

/**
 * The values without the leading and trailing tokens they all share. One token always stays, and
 * a shared token stays as context when only numbers would follow it (`pulsusdb-01`, not `01`).
 */
export function stripCommon(values: readonly string[]): string[] {
  if (values.some((v) => ADDRESS.test(v))) return [...values];
  const parts = values.map((v) => v.split(SPLIT));
  const minLen = Math.min(...parts.map((p) => p.length));
  const same = (at: (p: readonly string[]) => string | undefined): boolean => {
    const first = at(parts[0] ?? []);
    return first !== undefined && parts.every((p) => at(p) === first);
  };
  // Leading (token, separator) pairs shared by all, leaving at least one token.
  let lead = 0;
  while (2 * lead + 2 < minLen && same((p) => p[2 * lead]) && same((p) => p[2 * lead + 1])) {
    lead++;
  }
  if (lead > 0 && parts.every((p) => NUMERIC.test(p[2 * lead] ?? ''))) lead--;
  const rest = parts.map((p) => p.slice(2 * lead));
  const restMin = Math.min(...rest.map((p) => p.length));
  const sameEnd = (k: number): boolean => {
    const r0 = rest[0] ?? [];
    const first = r0[r0.length - 1 - k];
    return first !== undefined && rest.every((p) => p[p.length - 1 - k] === first);
  };
  // Trailing (separator, token) pairs shared by all, leaving at least one token.
  let trail = 0;
  while (2 * trail + 2 < restMin && sameEnd(2 * trail) && sameEnd(2 * trail + 1)) trail++;
  if (trail > 0 && rest.every((p) => NUMERIC.test(p[p.length - 1 - 2 * trail] ?? ''))) trail--;
  return rest.map((p) => p.slice(0, p.length - 2 * trail).join(''));
}

/** The short names of label sets (see the module): one per set, in order. */
export function shortNames(sets: readonly Labels[]): string[] {
  const full = sets.map((l) => shownSeriesName(l));
  if (sets.length <= 1) return full;
  // Every label in first-seen order, with its values (absent: '').
  const keys: string[] = [];
  for (const l of sets) for (const k of Object.keys(l)) if (!keys.includes(k)) keys.push(k);
  const valuesOf = (k: string): string[] => sets.map((l) => l[k] ?? '');
  const varying = keys
    .map((k) => {
      const values = valuesOf(k);
      return { values, n: new Set(values).size };
    })
    .filter((c) => c.n > 1)
    // The most varied first; ties keep their first-seen order (the sort is stable).
    .sort((a, b) => b.n - a.n);
  const joined = (cols: readonly (readonly string[])[]): string[] =>
    sets.map((_, i) =>
      cols
        .map((c) => c[i] ?? '')
        .filter((v) => v !== '')
        .join(' · '),
    );
  const chosen: string[][] = [];
  for (const c of varying) {
    chosen.push(c.values);
    if (unique(joined(chosen))) break;
  }
  const raw = joined(chosen);
  if (!unique(raw) || raw.some((n) => n === '')) return full;
  // The shortest unique form: host names shortened, ports and shared ends stripped; then the
  // same with whole host names; then shared ends only; then raw.
  const forms = [
    (v: readonly string[]) => stripCommon(shortHosts(v.map((x) => x.replace(PORT, '')))),
    (v: readonly string[]) => stripCommon(v.map((x) => x.replace(PORT, ''))),
    (v: readonly string[]) => stripCommon(v),
  ];
  for (const form of forms) {
    const named = joined(chosen.map((v) => form(v)));
    if (unique(named) && named.every((n) => n !== '')) return named;
  }
  return raw;
}

/**
 * The lanes' names by series key: the legend's `names` when the panel has them, else the short
 * names; null for a frame without series.
 */
export function laneNames(data: FrameData, names: SeriesNames | null): SeriesNames | null {
  if (data.kind !== 'series') return null;
  if (names !== null && names.size === data.series.length) return names;
  const short = shortNames(data.series.map((s) => s.labels));
  return new Map(data.series.map((s, i) => [s.key, short[i] ?? shownSeriesName(s.labels)]));
}
