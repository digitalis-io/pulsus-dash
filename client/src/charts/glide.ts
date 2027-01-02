/**
 * Glides an element to a moving target: every display frame it covers a fixed share of what is
 * left, by elapsed time, so the speed follows the pointer's without steps at any refresh rate. The
 * position is fractional while it moves and whole at rest, so the text lands sharp. It writes
 * `translate` only (no layout) and stops its frames at rest.
 */

/** The time in which the distance left falls to a third (ms): smooth, without trailing. */
const TAU_MS = 38;
/** That of what follows the pointer itself, frame by frame: in place about 50 ms after it rests. */
export const FOLLOW_TAU_MS = 14;
/** At rest within this distance (CSS px). */
const REST_PX = 0.2;
/** The longest frame counted: after a stall it eases on instead of leaping. */
const MAX_FRAME_MS = 50;

interface Glide {
  x: number;
  y: number;
  toX: number;
  toY: number;
  raf: number;
  at: number;
  tau: number;
}

const glides = new WeakMap<HTMLElement, Glide>();

const write = (el: HTMLElement, x: number, y: number): void => {
  el.style.translate = `${String(x)}px ${String(y)}px`;
};

/** Whether motion is on (`:root[data-motion='full']`); under reduced motion a glide is a cut. */
const moves = (): boolean => document.documentElement.dataset['motion'] === 'full';

/** Puts `el` at (x, y) at once and ends its glide. */
export function placeAt(el: HTMLElement, x: number, y: number): void {
  const g = glides.get(el);
  if (g !== undefined && g.raf !== 0) cancelAnimationFrame(g.raf);
  const [rx, ry] = [Math.round(x), Math.round(y)];
  glides.set(el, { x: rx, y: ry, toX: rx, toY: ry, raf: 0, at: 0, tau: TAU_MS });
  write(el, rx, ry);
}

/** Sends `el` to (x, y) from where it is; one never placed is put there at once. */
export function glideTo(el: HTMLElement, x: number, y: number, tau = TAU_MS): void {
  const g = glides.get(el);
  if (g === undefined || !moves()) {
    placeAt(el, x, y);
    return;
  }
  g.toX = Math.round(x);
  g.toY = Math.round(y);
  g.tau = tau;
  if (g.raf !== 0 || (g.x === g.toX && g.y === g.toY)) return;
  const step = (now: number): void => {
    const dt = g.at === 0 ? 1000 / 60 : Math.min(MAX_FRAME_MS, Math.max(0, now - g.at));
    g.at = now;
    const k = 1 - Math.exp(-dt / g.tau);
    g.x += (g.toX - g.x) * k;
    g.y += (g.toY - g.y) * k;
    if (Math.abs(g.toX - g.x) < REST_PX && Math.abs(g.toY - g.y) < REST_PX) {
      g.x = g.toX;
      g.y = g.toY;
      g.raf = 0;
      g.at = 0;
    } else g.raf = requestAnimationFrame(step);
    write(el, Math.round(g.x * 100) / 100, Math.round(g.y * 100) / 100);
  };
  g.at = 0;
  g.raf = requestAnimationFrame(step);
}

/** Ends `el`'s glide and forgets its place: its next one starts where it is put. */
export function endGlide(el: HTMLElement): void {
  const g = glides.get(el);
  if (g !== undefined && g.raf !== 0) cancelAnimationFrame(g.raf);
  glides.delete(el);
}
