/**
 * The hover readout's placement: the card never covers the plot, and sits as close to the cursor as
 * it can. It hugs the plot on one of four sides: above or below (over the panel's header band or
 * axis, horizontally on the cursor), or right or left (vertically on the cursor). The nearest side
 * that fits on screen wins; the side it is already on is kept until another is clearly nearer, so
 * the card does not jump as the cursor crosses the middle. Every position is clamped to the
 * viewport. The card is a manual popover in the top layer, so no panel or grid clips it.
 */
import { type RefObject, useCallback, useLayoutEffect, useState } from 'react';
import type { HoverEvent, PlotRect } from '../engine/api';
import { formatHourMinute } from '../i18n/format';
import { t } from '../i18n/t';
import { useTimeZone } from '../state/timeZone';
import { space } from '../styles/tokens';

/** A rectangle in viewport CSS px. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type ReadoutSide = 'right' | 'left' | 'above' | 'below';

export interface ReadoutPlacement {
  readonly x: number;
  readonly y: number;
  readonly side: ReadoutSide;
}

export interface ReadoutInput {
  /** The panel the card sits beside (a board panel, or the chart frame itself). */
  readonly panel: Box;
  /** The plot rectangle, which the card must not cover. */
  readonly plot: Box;
  readonly card: { readonly width: number; readonly height: number };
  readonly cursorX: number;
  readonly cursorY: number;
  readonly viewport: { readonly width: number; readonly height: number };
  /** The space between the card and the plot, and the card and the viewport edge. */
  readonly gap: number;
  /** The side the card is on now, kept unless another side is nearer by more than `SWITCH_PX`. */
  readonly side?: ReadoutSide;
}

/** How much nearer another side must be before the card moves off its current side. */
export const SWITCH_PX = 32;

/** `v` clamped to [lo, hi]; `lo` wins when the range is empty. */
function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(v, hi));
}

export function placeReadout(p: ReadoutInput): ReadoutPlacement {
  const { plot, card, viewport, gap } = p;
  const cx = clamp(p.cursorX - card.width / 2, gap, viewport.width - gap - card.width);
  const cy = clamp(p.cursorY - card.height / 2, gap, viewport.height - gap - card.height);
  const above = plot.y - gap - card.height;
  const below = plot.y + plot.height + gap;
  const right = plot.x + plot.width + gap;
  const left = plot.x - gap - card.width;
  const candidates: (ReadoutPlacement & { readonly fits: boolean })[] = [
    { x: cx, y: above, side: 'above', fits: above >= gap },
    { x: cx, y: below, side: 'below', fits: below + card.height <= viewport.height - gap },
    { x: right, y: cy, side: 'right', fits: right + card.width <= viewport.width - gap },
    { x: left, y: cy, side: 'left', fits: left >= gap },
  ];
  // The distance from the cursor to the nearest point of the card.
  const distance = (c: ReadoutPlacement): number => {
    const dx = Math.max(c.x - p.cursorX, 0, p.cursorX - (c.x + card.width));
    const dy = Math.max(c.y - p.cursorY, 0, p.cursorY - (c.y + card.height));
    return Math.hypot(dx, dy);
  };
  let best: ReadoutPlacement | null = null;
  let bestD = Infinity;
  for (const c of candidates) {
    if (!c.fits) continue;
    const d = distance(c) - (c.side === p.side ? SWITCH_PX : 0);
    if (d < bestD) {
      best = { x: c.x, y: c.y, side: c.side };
      bestD = d;
    }
  }
  return best ?? { x: cx, y: Math.max(gap, above), side: 'above' };
}

/** The board panel around `host`, else `host`. */
function panelOf(host: HTMLElement): HTMLElement {
  return host.closest<HTMLElement>('[data-panel]') ?? host;
}

function popoverSupported(el: HTMLElement): boolean {
  return typeof el.showPopover === 'function';
}

function setOpen(el: HTMLElement, open: boolean): void {
  if (!popoverSupported(el)) return;
  if (open && !el.matches(':popover-open')) el.showPopover();
  if (!open && el.matches(':popover-open')) el.hidePopover();
}

const px = (v: number): string => `${String(Math.round(v))}px`;

/**
 * Places the readout `tip` for an anchor (host CSS px) outside the panel of `host`, beside
 * `plot`. Null hides it. The first placement after showing skips the follow transition, so the
 * card fades in where it belongs rather than sliding from the corner.
 */
export function useReadout(
  tipRef: RefObject<HTMLElement | null>,
  hostRef: RefObject<HTMLElement | null>,
  anchor: { readonly xCss: number; readonly yCss: number } | null,
  plot: PlotRect | null,
  deps: readonly unknown[],
): void {
  useLayoutEffect(() => {
    const tip = tipRef.current;
    const host = hostRef.current;
    if (tip === null || host === null) return;
    if (anchor === null) {
      setOpen(tip, false);
      delete tip.dataset['follow'];
      return;
    }
    const fresh = tip.dataset['follow'] === undefined;
    setOpen(tip, true);
    const h = host.getBoundingClientRect();
    const pr = plot ?? { x: 0, y: 0, width: h.width, height: h.height };
    const placed = placeReadout({
      panel: panelOf(host).getBoundingClientRect(),
      plot: { x: h.x + pr.x, y: h.y + pr.y, width: pr.width, height: pr.height },
      card: { width: tip.offsetWidth, height: tip.offsetHeight },
      cursorX: h.x + anchor.xCss,
      cursorY: h.y + anchor.yCss,
      viewport: {
        width: document.documentElement.clientWidth,
        height: document.documentElement.clientHeight,
      },
      gap: space['2'],
      ...(fresh ? {} : { side: tip.dataset['side'] as ReadoutSide }),
    });
    // Without the popover top layer the card stays absolute in the host.
    const [ox, oy] = popoverSupported(tip) ? [0, 0] : [h.x, h.y];
    tip.dataset['side'] = placed.side;
    tip.style.translate = `${px(placed.x - ox)} ${px(placed.y - oy)}`;
    if (fresh) {
      // Commit the start position before the follow transition is enabled.
      tip.getBoundingClientRect();
      tip.dataset['follow'] = '';
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the caller lists what moves the card
  }, deps);
}

/** The crosshair's values for a legend: series key to value, and the column's label. */
export interface HoveredValues {
  readonly label: string;
  readonly values: ReadonlyMap<string, number>;
}

/** The legend's hovered values for a time hover; null for none (the legend shows Last). */
export function hoveredValues(h: HoverEvent | null, tz: string): HoveredValues | null {
  if (h === null || h.tMs === null) return null;
  return {
    label: t('explore.table.lastAt', { time: formatHourMinute(h.tMs, tz) }),
    values: new Map(h.rows.map((r) => [r.key, r.value])),
  };
}

/** A chart's hovered values for its legend, and the `onHover` that feeds them. */
export function useHoveredValues(): [HoveredValues | null, (h: HoverEvent | null) => void] {
  const tz = useTimeZone();
  const [hovered, setHovered] = useState<HoveredValues | null>(null);
  const onHover = useCallback(
    (h: HoverEvent | null) => {
      setHovered(hoveredValues(h, tz));
    },
    [tz],
  );
  return [hovered, onHover];
}

/**
 * Holds `ref`'s element at its current height while `active` (a legend beside a hovered chart):
 * the hovered values may rewrap it, and the chart it shares a stack with would resize and so end
 * its own hover.
 */
export function useHeightLock(ref: RefObject<HTMLElement | null>, active: boolean): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || !active) return;
    // The exact (fractional) height: a rounded one would nudge the chart beside it by a
    // sub-pixel, and that resize clears the chart and ends the hover that set this lock.
    el.style.height = `${String(el.getBoundingClientRect().height)}px`;
    el.style.overflow = 'hidden';
    return () => {
      el.style.height = '';
      el.style.overflow = '';
    };
  }, [ref, active]);
}
