/**
 * Whether a chart may draw its area (#282 Part 2b §4.3; ADR-0036, T08-019): false while forced
 * colours are active or reduced transparency is asked for, true otherwise and without
 * `matchMedia`. It follows each query's `change`. The area repeats the series hue and encodes
 * nothing, so greyscale needs nothing, and nothing animates.
 *
 * `useGlowAllowed` is the same for the 3D lines' halo (owner decision 2026-11-30, T27 §4.3): false
 * while forced colours are active.
 */
import { useEffect, useState } from 'react';

const AREA = ['(forced-colors: active)', '(prefers-reduced-transparency: reduce)'] as const;
const GLOW = ['(forced-colors: active)'] as const;

function allowed(queries: readonly string[]): boolean {
  if (typeof globalThis.matchMedia !== 'function') return true;
  return queries.every((q) => !globalThis.matchMedia(q).matches);
}

function useNoneMatch(queries: readonly string[]): boolean {
  const [ok, setOk] = useState(() => allowed(queries));
  useEffect(() => {
    if (typeof globalThis.matchMedia !== 'function') return undefined;
    const lists = queries.map((q) => globalThis.matchMedia(q));
    const on = (): void => {
      setOk(allowed(queries));
    };
    for (const l of lists) l.addEventListener('change', on);
    on();
    return () => {
      for (const l of lists) l.removeEventListener('change', on);
    };
  }, [queries]);
  return ok;
}

export function useAreaAllowed(): boolean {
  return useNoneMatch(AREA);
}

export function useGlowAllowed(): boolean {
  return useNoneMatch(GLOW);
}
