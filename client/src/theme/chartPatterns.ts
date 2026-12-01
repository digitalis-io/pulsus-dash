/**
 * The "Patterns on charts" preference (T21-003, T22 §4 as amended; owner decision 2026-11-30):
 * category patterns over pie wedges, histogram groups, state timeline categories, geomap groups and
 * their legend swatches are an opt-in accessibility aid, off by default. Charts show clean colour
 * fills; categories are told apart without colour by their visible names (labels, the legend, the
 * tooltip). The no-data and stale `hatch` carries meaning, not identity, and is not governed here.
 *
 * The preference is Off (the default) or On, kept in `localStorage` beside the theme and the motion
 * (`pulsus-dash.patterns`); every storage access is guarded, so a blocked storage keeps the
 * preference for this page only. Forced colours or a high-contrast request (`forced-colors: active`,
 * `prefers-contrast: more`) turns patterns on whatever the preference says.
 *
 * Two readers, one resolution (the Motion preference's mechanism, `theme/motion`):
 * - script: `chartPatterns()`, read when a frame draws, and `subscribePatterns` to redraw on a change;
 * - CSS: `data-patterns="on|off"` on the root element, set by `installPatterns` before the first
 *   render and kept current on a preference or system change.
 */
export type PatternsPref = 'off' | 'on';

export const PATTERNS_KEY = 'pulsus-dash.patterns';
export const PATTERNS_PREFS: readonly PatternsPref[] = ['off', 'on'];
/** The system settings that turn patterns on whatever the preference (only this module names them). */
export const FORCED_COLOURS = '(forced-colors: active)';
export const MORE_CONTRAST = '(prefers-contrast: more)';

export function isPatternsPref(v: unknown): v is PatternsPref {
  return v === 'off' || v === 'on';
}

function safeStorage(): Storage | null {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export function readPatternsPref(storage: Storage | null): PatternsPref {
  try {
    const v = storage?.getItem(PATTERNS_KEY);
    return isPatternsPref(v) ? v : 'off';
  } catch {
    return 'off';
  }
}

export function writePatternsPref(storage: Storage | null, p: PatternsPref): void {
  try {
    storage?.setItem(PATTERNS_KEY, p);
  } catch {
    // Storage unavailable: the preference lives for this page only.
  }
}

/** Forced colours or high contrast turn patterns on; otherwise the preference decides. */
export function resolvePatterns(p: PatternsPref, systemForces: boolean): boolean {
  return systemForces || p === 'on';
}

export function applyPatterns(on: boolean, root: HTMLElement = document.documentElement): void {
  root.dataset['patterns'] = on ? 'on' : 'off';
}

/** The page's media queries; false without `matchMedia` or when it throws. */
function pageMedia(query: string): boolean {
  try {
    return typeof globalThis.matchMedia === 'function' && globalThis.matchMedia(query).matches;
  } catch {
    return false;
  }
}

/** Whether the system asks for patterns (forced colours or more contrast), through `media`. */
export function systemForcesPatterns(media: (query: string) => boolean = pageMedia): boolean {
  return media(FORCED_COLOURS) || media(MORE_CONTRAST);
}

let current: PatternsPref | null = null;
const listeners = new Set<() => void>();

/** The current preference (read from storage once, then kept in memory). */
export function patternsPref(): PatternsPref {
  current ??= readPatternsPref(safeStorage());
  return current;
}

/** Stores the preference, applies it to the root element at once and tells the subscribers. */
export function setPatternsPref(p: PatternsPref): void {
  writePatternsPref(safeStorage(), p);
  if (p === current) return;
  current = p;
  if (typeof document !== 'undefined') applyPatterns(resolvePatterns(p, systemForcesPatterns()));
  for (const cb of listeners) cb();
}

/** Called on a preference change and on a system change (while `installPatterns` runs). */
export function subscribePatterns(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/**
 * Whether category patterns are drawn now: the preference, or the system forcing them. `media`
 * answers a media query (default the page's `matchMedia`); an engine passes its own.
 */
export function chartPatterns(media: (query: string) => boolean = pageMedia): boolean {
  return resolvePatterns(patternsPref(), systemForcesPatterns(media));
}

/**
 * Sets `data-patterns` on `root` now, and again on every preference change and every system change
 * (which also tells the subscribers, so frames redraw). Returns the uninstall.
 */
export function installPatterns(root: HTMLElement = document.documentElement): () => void {
  const apply = (): void => {
    applyPatterns(chartPatterns(), root);
  };
  apply();
  const off = subscribePatterns(apply);
  const mqls: MediaQueryList[] = [];
  const onSystem = (): void => {
    for (const cb of listeners) cb();
  };
  for (const q of [FORCED_COLOURS, MORE_CONTRAST]) {
    try {
      if (typeof globalThis.matchMedia === 'function') mqls.push(globalThis.matchMedia(q));
    } catch {
      // No media query: the preference alone.
    }
  }
  for (const m of mqls) m.addEventListener('change', onSystem);
  return () => {
    off();
    for (const m of mqls) m.removeEventListener('change', onSystem);
  };
}
