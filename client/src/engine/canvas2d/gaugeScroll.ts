/**
 * A bar gauge's row scroll on Canvas 2D (ADR-0047 §5, §7), split from `Canvas2DEngine.ts`: the
 * offset (CSS px from the top, clamped by each draw to the layout's `maxScroll`), a plain wheel that
 * moves it when the rows overflow and can move that way, the reveal of a focused row, and the
 * focus key that `setFocusMark` asked for before the first draw.
 */
import type { GaugePick } from './barchart';

/** A wheel's travel in CSS px: pixels as given, lines as one row each, pages as the viewport. */
function wheelPx(e: WheelEvent, g: GaugePick): number {
  if (e.deltaMode === 1) return e.deltaY * g.pitch;
  if (e.deltaMode === 2) return e.deltaY * g.height;
  return e.deltaY;
}

export class GaugeScroll {
  /** The rows' scroll now. */
  offset = 0;
  /** A `setFocusMark` key held until the gauge is drawn. */
  pending: string | null = null;

  /** `moved` redraws the layer: the rows in view changed. */
  constructor(private readonly moved: () => void) {}

  /** A layer was drawn: the offset it clamped to. */
  drawn(g: GaugePick | null): void {
    if (g !== null) this.offset = g.scroll;
  }

  /**
   * A wheel over the gauge: true when it scrolled the rows (the frame keeps it); false leaves it
   * to the page (no rows to scroll, an end, or Ctrl and Meta: the browser's zoom).
   */
  wheel(e: WheelEvent, g: GaugePick | null): boolean {
    if (g === null || !(g.maxScroll > 0) || e.ctrlKey || e.metaKey) return false;
    const next = Math.min(g.maxScroll, Math.max(0, this.offset + wheelPx(e, g)));
    if (next === this.offset) return false;
    this.offset = next;
    this.moved();
    return true;
  }

  /** Scrolls so that row `i` is in view (a keyboard move, `setFocusMark`). */
  reveal(i: number, g: GaugePick | null): void {
    if (g === null) return;
    const top = i * g.pitch;
    let next = this.offset;
    if (top < next) next = top;
    else if (top + g.pitch > next + g.height) next = top + g.pitch - g.height;
    next = Math.min(g.maxScroll, Math.max(0, next));
    if (next === this.offset) return;
    this.offset = next;
    this.moved();
  }
}
