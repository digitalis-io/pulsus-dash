/**
 * Tabular figures on a canvas (stub: the test comes first).
 */
import type { Ctx2D } from './ctx';

export function fillTabular(ctx: Ctx2D, text: string, x: number, y: number): void {
  ctx.fillText(text, x, y);
}
