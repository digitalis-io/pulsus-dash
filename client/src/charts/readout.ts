/**
 * The hover readout's placement: the card never covers the plot, and sits as close to the cursor as
 * it can. It hugs the plot on one of four sides: above or below (over the panel's header band or
 * axis, horizontally on the cursor), the nearer that fits on screen; only when neither does, right or
 * left (vertically on the cursor). The side it opened on is kept for the whole hover, so it moves with
 * the cursor along one line and never sweeps across the plot. Every position is clamped to the
 * viewport. The card is a manual popover in the top layer, so no panel or grid clips it.
 */
import {
  type RefObject,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { HoverEvent, PlotRect } from '../engine/api';
import { formatHourMinute } from '../i18n/format';
import { t } from '../i18n/t';
import { useTimeZone } from '../state/timeZone';
import { space } from '../styles/tokens';
import { fitLabels, unfit } from './fitLabels';
import { endGlide, FOLLOW_TAU_MS, glideTo, placeAt } from './glide';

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
  /** The side the card is on now, kept for as long as it fits. */
  readonly side?: ReadoutSide;
}

/** `v` clamped to [lo, hi]; `lo` wins when the range is empty. */
function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(v, hi));
}

/** Added to a place beside the plot, so it is taken only when neither above nor below fits. */
const BESIDE = 1e6;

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
  const place = (c: ReadoutPlacement): ReadoutPlacement => ({ x: c.x, y: c.y, side: c.side });
  const kept = candidates.find((c) => c.fits && c.side === p.side);
  if (kept !== undefined) return place(kept);
  let best: ReadoutPlacement | null = null;
  let bestD = Infinity;
  for (const c of candidates) {
    if (!c.fits) continue;
    const beside = c.side === 'left' || c.side === 'right';
    const d = distance(c) + (beside ? BESIDE : 0);
    if (d < bestD) {
      best = place(c);
      bestD = d;
    }
  }
  return best ?? { x: cx, y: Math.max(gap, above), side: 'above' };
}

/** The 3D tooltip's offset from the pointer, CSS px (owner decision 2026-11-30). */
export const NEAR_OFFSET = 14;

export interface NearInput {
  /** The box the card stays inside (the 3D workspace's modal). */
  readonly bounds: Box;
  readonly card: { readonly width: number; readonly height: number };
  readonly cursorX: number;
  readonly cursorY: number;
  /** The space kept from the bounds' edges. */
  readonly gap: number;
}

/**
 * The 3D tooltip beside the pointer (owner decision 2026-11-30: the 3D modal is not bound by the
 * 2D rule): `NEAR_OFFSET` down and right of it, flipped left or above near the bounds' edges, and
 * clamped inside them. The pointer's point is never under the card: the card keeps the offset
 * from it on both axes unless clamping leaves no room.
 */
export function placeNear(p: NearInput): ReadoutPlacement {
  const { bounds: b, card, gap } = p;
  const right = p.cursorX + NEAR_OFFSET;
  const below = p.cursorY + NEAR_OFFSET;
  const flipX = right + card.width > b.x + b.width - gap;
  const flipY = below + card.height > b.y + b.height - gap;
  const x = flipX ? p.cursorX - NEAR_OFFSET - card.width : right;
  const y = flipY ? p.cursorY - NEAR_OFFSET - card.height : below;
  return {
    x: clamp(x, b.x + gap, b.x + b.width - gap - card.width),
    y: clamp(y, b.y + gap, b.y + b.height - gap - card.height),
    side: flipX ? 'left' : flipY ? 'above' : 'right',
  };
}

/** From the pointer to a card over or under it, a finger's room, and from the point in hand, CSS px. */
const FINGER = 32;
const POINT = 12;
/** A card beside the pointer may be as narrow as this, CSS px. */
const NARROW = 220;

export interface BesideInput {
  readonly cursorX: number;
  readonly cursorY: number;
  /** The crosshair, and the y of the dot on it; null: no dot. */
  readonly pointX: number;
  readonly pointY: number | null;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly gap: number;
}

/** The room that a card has on each side of the pointer and the point, clear of both. */
export interface RoomAround {
  readonly right: number;
  readonly left: number;
  readonly above: number;
  readonly below: number;
}

export function roomAround(p: BesideInput): RoomAround {
  const { cursorX, cursorY, pointX, viewport, gap } = p;
  const pointY = p.pointY ?? cursorY;
  return {
    right: viewport.width - gap - Math.max(cursorX, pointX) - NEAR_OFFSET,
    left: Math.min(cursorX, pointX) - NEAR_OFFSET - gap,
    above: Math.min(cursorY - FINGER, pointY - POINT) - gap,
    below: viewport.height - gap - Math.max(cursorY + FINGER, pointY + POINT),
  };
}

/** How large a card may be there: as wide as `natural` where a side has that, as a side has it, else over or under. */
export function roomFor(
  p: BesideInput,
  natural: number,
): { readonly width: number; readonly height: number; readonly beside: boolean } {
  const r = roomAround(p);
  const side = Math.max(r.right, r.left);
  const tall = p.viewport.height - 2 * p.gap;
  if (side >= Math.min(natural, NARROW))
    return { width: Math.floor(side), height: tall, beside: true };
  return {
    width: p.viewport.width - 2 * p.gap,
    height: Math.floor(Math.max(r.above, r.below)),
    beside: false,
  };
}

/**
 * The card of one series, in the window: right of the pointer and of the crosshair, else left of both; where it has room on
 * neither side, over the pointer and the point in hand, else under them.
 */
export function placeBeside(
  p: BesideInput & { readonly card: { readonly width: number; readonly height: number } },
): ReadoutPlacement {
  const { card, cursorX, cursorY, viewport, gap } = p;
  const r = roomAround(p);
  const inY = (y: number): number => clamp(y, gap, viewport.height - gap - card.height);
  const beside = inY(cursorY + NEAR_OFFSET);
  if (card.width <= r.right) return { x: viewport.width - gap - r.right, y: beside, side: 'right' };
  if (card.width <= r.left) return { x: gap + r.left - card.width, y: beside, side: 'left' };
  const x = clamp(cursorX - card.width / 2, gap, viewport.width - gap - card.width);
  return card.height <= r.above || r.above >= r.below
    ? { x, y: Math.max(gap, gap + r.above - card.height), side: 'above' }
    : { x, y: inY(viewport.height - gap - r.below), side: 'below' };
}

/** The board panel around `host`, else `host`. */
function panelOf(host: HTMLElement): HTMLElement {
  return host.closest<HTMLElement>('[data-panel]') ?? host;
}

function popoverSupported(el: HTMLElement): boolean {
  return typeof el.showPopover === 'function';
}

/** The card's border and padding, which its content's width leaves out. */
const chrome = (tip: HTMLElement): number => {
  const c = getComputedStyle(tip);
  return [c.paddingLeft, c.paddingRight, c.borderLeftWidth, c.borderRightWidth].reduce(
    (n, x) => n + (Number.parseFloat(x) || 0),
    0,
  );
};

function setOpen(el: HTMLElement, open: boolean): void {
  if (!popoverSupported(el)) return;
  if (open && !el.matches(':popover-open')) el.showPopover();
  if (!open && el.matches(':popover-open')) el.hidePopover();
}

export interface ReadoutOptions {
  /**
   * Beside the pointer, not outside the panel: in 3D inside the modal (`host`, `placeNear`), for one series in 2D
   * anywhere in the window (`window`, `placeBeside`).
   */
  readonly near?: 'host' | 'window' | false;
  /**
   * The card follows the pointer itself, move by move, and not only each new anchor (a chart's
   * hover steps from sample to sample, and its values come a little behind the pointer).
   */
  readonly track?: boolean;
  /** What lies under the plot and stays readable with the card below: the time labels' band. */
  readonly foot?: number;
}

/**
 * Places the readout `tip` for an anchor (host CSS px) outside the panel of `host`, beside
 * `plot`. Null hides it. It glides there (`glide.ts`); the first placement after showing is a cut,
 * so the card fades in where it belongs rather than sliding from the corner. While it is shown it
 * only grows wider: a value one digit shorter would otherwise shift the whole card.
 */
export function useReadout(
  tipRef: RefObject<HTMLElement | null>,
  hostRef: RefObject<HTMLElement | null>,
  anchor: { readonly xCss: number; readonly yCss: number; readonly pointY?: number } | null,
  plot: PlotRect | null,
  deps: readonly unknown[],
  { near = false, track = false, foot = 0 }: ReadoutOptions = {},
): void {
  /** The pointer over the host (viewport CSS px); null when it left or a key took over. */
  const pointer = useRef<{ readonly x: number; readonly y: number } | null>(null);
  /** Moves the shown card for a cursor, with the boxes measured at the last anchor. */
  const follow = useRef<((x: number, y: number) => void) | null>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!track || host === null) return;
    const move = (e: PointerEvent): void => {
      pointer.current = { x: e.clientX, y: e.clientY };
      follow.current?.(e.clientX, e.clientY);
    };
    const drop = (): void => {
      pointer.current = null;
    };
    host.addEventListener('pointermove', move, { passive: true, capture: true });
    host.addEventListener('pointerleave', drop);
    host.addEventListener('keydown', drop, true);
    return () => {
      host.removeEventListener('pointermove', move, true);
      host.removeEventListener('pointerleave', drop);
      host.removeEventListener('keydown', drop, true);
    };
  }, [hostRef, track]);
  useLayoutEffect(() => {
    const tip = tipRef.current;
    const host = hostRef.current;
    if (tip === null || host === null) return;
    if (anchor === null) {
      follow.current = null;
      setOpen(tip, false);
      endGlide(tip);
      delete tip.dataset['follow'];
      tip.style.minWidth = '';
      unfit(tip);
      return;
    }
    const fresh = tip.dataset['follow'] === undefined;
    setOpen(tip, true);
    const h = host.getBoundingClientRect();
    const pr = plot ?? { x: 0, y: 0, width: h.width, height: h.height };
    const bounds = (host.closest<HTMLElement>('[role="dialog"]') ?? host).getBoundingClientRect();
    if (near === 'host') fitLabels(tip, bounds.height - 2 * space['2']);
    let card = { width: tip.offsetWidth, height: tip.offsetHeight };
    if (near !== 'window') tip.style.minWidth = `${String(card.width)}px`;
    const panel = panelOf(host).getBoundingClientRect();
    const viewport = {
      width: document.documentElement.clientWidth,
      height: document.documentElement.clientHeight,
    };
    // Without the popover top layer the card stays absolute in the host.
    const [ox, oy] = popoverSupported(tip) ? [0, 0] : [h.x, h.y];
    const gap = space['2'];
    let natural = 0;
    let fitted = '';
    /** One series' card, as large as there is room for it where the pointer is. */
    const fit = (at: BesideInput): void => {
      if (fitted === '') {
        // As wide as it would be with the whole window.
        tip.style.removeProperty('--card-room');
        fitLabels(tip, Infinity);
        natural = tip.offsetWidth;
      }
      const room = roomFor(at, natural);
      const width = Math.min(room.width, natural);
      const key = `${String(width)} ${String(room.height)}`;
      if (key === fitted) return;
      fitted = key;
      tip.style.setProperty('--card-room', `${String(width - chrome(tip))}px`);
      fitLabels(tip, room.height);
      card = { width: tip.offsetWidth, height: tip.offsetHeight };
    };
    const put = (cursorX: number, cursorY: number, cut: boolean): void => {
      const at: BesideInput = {
        cursorX,
        cursorY,
        pointX: h.x + anchor.xCss,
        pointY: anchor.pointY === undefined ? null : h.y + anchor.pointY,
        viewport,
        gap,
      };
      if (near === 'window') fit(at);
      const placed =
        near === 'host'
          ? placeNear({ bounds, card, cursorX, cursorY, gap })
          : near === 'window'
            ? placeBeside({ ...at, card })
            : placeReadout({
                panel,
                plot: { x: h.x + pr.x, y: h.y + pr.y, width: pr.width, height: pr.height + foot },
                card,
                cursorX,
                cursorY,
                viewport,
                gap,
                ...(cut ? {} : { side: tip.dataset['side'] as ReadoutSide }),
              });
      // Beside the pointer, never across it from one side to the other.
      const isCut = cut || (near === 'window' && tip.dataset['side'] !== placed.side);
      tip.dataset['side'] = placed.side;
      const [x, y] = [placed.x - ox, placed.y - oy];
      if (isCut) placeAt(tip, x, y);
      else glideTo(tip, x, y, track ? FOLLOW_TAU_MS : undefined);
    };
    const live = track ? pointer.current : null;
    put(live?.x ?? h.x + anchor.xCss, live?.y ?? h.y + anchor.yCss, fresh);
    if (track) {
      follow.current = (x, y) => {
        put(x, y, false);
      };
    }
    tip.dataset['follow'] = '';
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the caller lists what moves the card
  }, deps);
}

/** The crosshair's values for a legend: series key to value, the column's label and the time in it. */
export interface HoveredValues {
  readonly label: string;
  readonly time: string;
  readonly values: ReadonlyMap<string, number>;
}

/** The legend's hovered values for a time hover; null for none (the legend shows Last). */
export function hoveredValues(h: HoverEvent | null, tz: string): HoveredValues | null {
  if (h === null || h.tMs === null) return null;
  const time = formatHourMinute(h.tMs, tz);
  return {
    label: t('explore.table.lastAt', { time }),
    time,
    values: new Map(h.rows.map((r) => [r.key, r.value])),
  };
}

/** A chart's hovered values for its legend, and the `onHover` that feeds them. */
export function useHoveredValues(): [HoveredValues | null, (h: HoverEvent | null) => void] {
  const tz = useTimeZone();
  const [hovered, setHovered] = useState<HoveredValues | null>(null);
  const onHover = useCallback(
    (h: HoverEvent | null) => {
      // A long legend after the chart's own card, and only for where the pointer is by then.
      startTransition(() => {
        setHovered(hoveredValues(h, tz));
      });
    },
    [tz],
  );
  return [hovered, onHover];
}

/**
 * Holds `ref`'s element at its resting height while `active` (a legend beside a hovered chart):
 * the hovered values may rewrap it, and the chart it shares a stack with would resize and so end
 * its own hover. The resting height is the one it had before the hover: a `ResizeObserver` keeps
 * it while inactive, since by the time `active` turns true the hovered render has already laid the
 * element out at its new height.
 */
export function useHeightLock(ref: RefObject<HTMLElement | null>, active: boolean): void {
  const rest = useRef<number | null>(null);
  const activeNow = useRef(active);
  const observed = useRef<{ el: HTMLElement; ro: ResizeObserver } | null>(null);
  useLayoutEffect(() => {
    activeNow.current = active;
    // The element may change (a table legend becomes a compact one): observe the current one.
    const el = ref.current;
    if (observed.current?.el === el) return;
    observed.current?.ro.disconnect();
    observed.current = null;
    rest.current = null;
    if (el === null) return;
    const ro = new ResizeObserver((entries) => {
      const e = entries[0];
      if (activeNow.current || e === undefined) return;
      // The layout size, not the drawn one: a dialog's zoom-open transform scales the latter.
      // `borderBoxSize` may be absent (older engines, jsdom): the content box then.
      const box = e.borderBoxSize as readonly ResizeObserverSize[] | undefined;
      rest.current = box?.[0]?.blockSize ?? e.contentRect.height;
    });
    ro.observe(el);
    observed.current = { el, ro };
  });
  useLayoutEffect(
    () => () => {
      observed.current?.ro.disconnect();
      observed.current = null;
    },
    [],
  );
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || !active) return;
    // The exact (fractional) height: a rounded one would nudge the chart beside it by a
    // sub-pixel, and that resize clears the chart and ends the hover that set this lock.
    const h = rest.current ?? el.getBoundingClientRect().height;
    el.style.height = `${String(h)}px`;
    el.style.overflow = 'hidden';
    return () => {
      el.style.height = '';
      el.style.overflow = '';
    };
  }, [ref, active]);
}
