/**
 * The width sent with a log run, held per grid step (plan #66 Part C §3.6): a resize within one
 * step keeps the value, so it changes no request key; a resize to another step replaces it.
 */
import { useState } from 'react';
import { logGrid } from '../data/step';

export interface StepWidth {
  readonly stepMs: number;
  /** Sent as `width_px`: the width last seen when the step changed. */
  readonly widthPx: number;
  /** The minimum it was taken under; absent = none. */
  readonly minMs?: number;
}

/**
 * `widthPx` null → `prev`. `logGrid(w.fromMs, w.toMs, widthPx)` null → null. The same `stepMs` as
 * `prev` → `prev` (the same object). `minMs`: a panel's least step (ADR-0092);
 * another one takes the new width, since the server would take another step from the held one. Otherwise `{ stepMs, widthPx }`.
 */
export function stepWidth(
  prev: StepWidth | null,
  w: { readonly fromMs: number; readonly toMs: number },
  widthPx: number | null,
  minMs = 0,
): StepWidth | null {
  if (widthPx === null) return prev;
  const g = logGrid(w.fromMs, w.toMs, widthPx, minMs);
  if (g === null) return null;
  if (prev?.stepMs === g.stepMs && (prev.minMs ?? 0) === minMs) return prev;
  return { stepMs: g.stepMs, widthPx, ...(minMs > 0 ? { minMs } : {}) };
}

/** `stepWidth` over the previous render's value (state updated during render, as `useExploreRun`'s `last`). */
export function useStepWidth(
  w: { readonly fromMs: number; readonly toMs: number },
  widthPx: number | null,
  minMs = 0,
): StepWidth | null {
  const [prev, setPrev] = useState<StepWidth | null>(null);
  const next = stepWidth(prev, w, widthPx, minMs);
  if (next !== prev) setPrev(next);
  return next;
}
