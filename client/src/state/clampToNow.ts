/**
 * The owner rule for moving a window (2026-11-28): zooming out and panning forward never move its
 * end past now. `to` is clamped to now and the width it loses is added to the past, so the window
 * keeps its width. A window that ends at or before now is returned as it is.
 */
export function clampToNow(fromMs: number, toMs: number, nowMs: number): [number, number] {
  if (!(toMs > nowMs) || !Number.isFinite(nowMs)) return [fromMs, toMs];
  return [nowMs - (toMs - fromMs), nowMs];
}
