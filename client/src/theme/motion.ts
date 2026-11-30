/**
 * The Motion preference and the one source of truth for reduced motion (VL-016 as amended,
 * T08-029). The preference is Follow system (the default), Full or Reduced, kept in `localStorage`
 * beside the theme (`pulsus-dash.motion`); every storage access is guarded, so a blocked storage
 * keeps the preference for this page only.
 *
 * Motion is reduced when the preference is Reduced, or when it follows the system and the system
 * asks for reduced motion (`prefers-reduced-motion: reduce`). Full overrides a system that reports
 * reduce when the user wants motion (some remote desktops and video walls do).
 *
 * Two readers, one resolution:
 * - script: `reducedMotion()`, read at the moment a motion would start, so a change applies at once;
 * - CSS: `data-motion="full|reduced"` on the root element, set by `installMotion` before the first
 *   render and kept current on a preference or system change. Style sheets select on it
 *   (`:global(:where(:root[data-motion='reduced'])) …`), never on the media query; the generated
 *   `tokens.css` alone also keeps the media query for a root without the attribute.
 *
 * Nothing else reads `prefers-reduced-motion`: `ci:token-lint`'s `motion-source` rule.
 */
export type MotionPref = 'system' | 'full' | 'reduced';
export type ResolvedMotion = 'full' | 'reduced';

export const MOTION_KEY = 'pulsus-dash.motion';
export const MOTION_PREFS: readonly MotionPref[] = ['system', 'full', 'reduced'];
/** The system setting's media query (only this module names it). */
export const PREFERS_REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

export function isMotionPref(v: unknown): v is MotionPref {
  return v === 'system' || v === 'full' || v === 'reduced';
}

function safeStorage(): Storage | null {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

export function readMotionPref(storage: Storage | null): MotionPref {
  try {
    const v = storage?.getItem(MOTION_KEY);
    return isMotionPref(v) ? v : 'system';
  } catch {
    return 'system';
  }
}

export function writeMotionPref(storage: Storage | null, p: MotionPref): void {
  try {
    storage?.setItem(MOTION_KEY, p);
  } catch {
    // Storage unavailable: the preference lives for this page only.
  }
}

/** The preference wins; Follow system takes the system setting. */
export function resolveMotion(p: MotionPref, systemReduces: boolean): ResolvedMotion {
  if (p === 'system') return systemReduces ? 'reduced' : 'full';
  return p;
}

export function applyMotion(r: ResolvedMotion, root: HTMLElement = document.documentElement): void {
  root.dataset['motion'] = r;
}

/** The page's media queries; false without `matchMedia` or when it throws. */
function pageMedia(query: string): boolean {
  try {
    return typeof globalThis.matchMedia === 'function' && globalThis.matchMedia(query).matches;
  } catch {
    return false;
  }
}

let current: MotionPref | null = null;
const listeners = new Set<() => void>();

/** The current preference (read from storage once, then kept in memory). */
export function motionPref(): MotionPref {
  current ??= readMotionPref(safeStorage());
  return current;
}

/** Stores the preference, applies it to the root element at once and tells the subscribers. */
export function setMotionPref(p: MotionPref): void {
  writeMotionPref(safeStorage(), p);
  if (p === current) return;
  current = p;
  if (typeof document !== 'undefined')
    applyMotion(resolveMotion(p, pageMedia(PREFERS_REDUCED_MOTION)));
  for (const cb of listeners) cb();
}

export function subscribeMotion(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

/**
 * Whether motion is reduced now: the preference over the system setting. `media` answers a media
 * query (default the page's `matchMedia`); an engine passes its own.
 */
export function reducedMotion(media: (query: string) => boolean = pageMedia): boolean {
  return resolveMotion(motionPref(), media(PREFERS_REDUCED_MOTION)) === 'reduced';
}

/**
 * Sets `data-motion` on `root` now, and again on every preference change and every system change.
 * Returns the uninstall.
 */
export function installMotion(root: HTMLElement = document.documentElement): () => void {
  const apply = (): void => {
    applyMotion(resolveMotion(motionPref(), pageMedia(PREFERS_REDUCED_MOTION)), root);
  };
  apply();
  const off = subscribeMotion(apply);
  let mql: MediaQueryList | null = null;
  try {
    mql =
      typeof globalThis.matchMedia === 'function'
        ? globalThis.matchMedia(PREFERS_REDUCED_MOTION)
        : null;
  } catch {
    mql = null;
  }
  mql?.addEventListener('change', apply);
  return () => {
    off();
    mql?.removeEventListener('change', apply);
  };
}
