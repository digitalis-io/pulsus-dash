/**
 * The histogram's input (ADR-0043, T21-015), split from `Canvas2DEngine.ts` as the bar chart's
 * `BarInput` is. Pointer: `hover` (a `BinHoverEvent`, `tMs` null) when the segment under the pointer
 * changes, null once on leaving every segment; a left press without a modifier released within
 * `DRAG_MIN_PX` (`chart-brush-min`) selects the segment under it (`select` with the `bin` item, or
 * null for an empty click), and one that travelled further is a value brush over the bins its
 * pixel extent overlaps (`brushBins`): `select` with an `xRange` item, or nothing when it overlaps
 * no bin. Keys on the key target (the bin listbox): ←/→ bins (empty included), ↑/↓ drawn groups,
 * Home/End, each a keyboard `hover`; Shift+←/→ anchors and extends the brush by whole bins (an
 * `xRange` item); Enter or Space selects the focused bin (count 0 included: the panel announces
 * "empty bin"); Escape drops the anchor and is left to the T25 ladder. The wheel, gestures, double
 * click and context menu are the frame's to ignore.
 *
 * The selection read (T21-015): `select(keys)` scans `selectedCounts` in 8 ms steps (T21-016); a
 * newer selection or new data aborts a running scan, and the frame keeps its last drawn counts
 * until the scan resolves.
 */
import type { BinHoverEvent, FrameEvents, HistogramFrame, HoverItem } from '../api';
import { binHoverItem } from '../../vis/transforms/binTarget';
import { brushBins, selectedCounts } from '../../vis/transforms/histogram';
import { yieldToMain } from '../../vis/transforms/slice';
import { histHit, segmentRect, columnRect, type HistOverlay, type HistPick } from './histogram';
import { DRAG_MIN_PX } from './input';

type Point = { readonly x: number; readonly y: number };
type Seg = { readonly index: number; readonly group: number };

/** The frame's emitter of `hover` and `select`. */
export type HistEmit = <E extends 'hover' | 'select'>(e: E, ev: FrameEvents[E]) => void;

interface Press {
  readonly pointerId: number;
  readonly x0: number;
  readonly y0: number;
  travel: number;
  /** The bins under the drag while it reaches `DRAG_MIN_PX`. */
  brush: { readonly first: number; readonly last: number } | null;
}

const NEXT: ReadonlySet<string> = new Set(['ArrowRight']);
const PREV: ReadonlySet<string> = new Set(['ArrowLeft']);

export class HistInput {
  private hover: Seg | null = null;
  private hoverSource: 'pointer' | 'keyboard' | null = null;
  private press: Press | null = null;
  private focus: Seg | null = null;
  private anchor: number | null = null;
  private focused = false;
  /** The brush of a Shift extension, drawn until the next move or blur. */
  private keyBrush: { readonly first: number; readonly last: number } | null = null;
  /** The selection read: the counts drawn, and the scan in flight. */
  private counts: Float64Array | null = null;
  private scan: AbortController | null = null;
  private scanned: { frame: HistogramFrame; keys: string } | null = null;

  /** `redraw` schedules an overlay-only frame; `relayer` redraws the layer (the selection). */
  constructor(
    private readonly emit: HistEmit,
    private readonly redraw: () => void,
    private readonly relayer: () => void,
    private readonly now: () => number,
  ) {}

  overlay(): HistOverlay {
    const b = this.press?.brush ?? this.keyBrush;
    return {
      hover: this.hoverSource === 'pointer' ? this.hover : null,
      focus: this.focused ? this.focus : null,
      brush: b,
    };
  }

  /** The selection's counts to draw; null = nothing dims. */
  selected(): Float64Array | null {
    return this.counts;
  }

  /**
   * The page selection (T21-015): the counts of the series with a key in `keys`, read in 8 ms
   * steps; none or no match draws nothing dimmed. An equal request for the same frame is ignored.
   */
  select(frame: HistogramFrame | null, keys: readonly string[]): void {
    const sig = [...keys].sort().join(',');
    if (frame !== null && this.scanned?.frame === frame && this.scanned.keys === sig) return;
    this.scan?.abort();
    this.scan = null;
    this.scanned = frame === null ? null : { frame, keys: sig };
    if (frame === null || keys.length === 0) {
      if (this.counts !== null) {
        this.counts = null;
        this.relayer();
      }
      return;
    }
    const ac = new AbortController();
    this.scan = ac;
    selectedCounts(frame, new Set(keys), {
      now: this.now,
      signal: ac.signal,
      yieldNow: yieldToMain,
    })
      .then((c) => {
        if (ac.signal.aborted) return;
        this.scan = null;
        this.counts = c;
        this.relayer();
      })
      .catch(() => {
        // A newer selection or new data aborted the scan: its own scan draws.
      });
  }

  /** A pointer move: the drag's brush, then `hover` when the segment under `p` changed. */
  move(pick: HistPick | null, pointerId: number, p: Point): void {
    const pr = this.press;
    if (pr !== null && pointerId === pr.pointerId && pick !== null) {
      pr.travel = Math.max(pr.travel, Math.hypot(p.x - pr.x0, p.y - pr.y0));
      if (pr.travel >= DRAG_MIN_PX) {
        const r = brushBins(pick.frame, pick.layout, pr.x0 - pick.plot.x, p.x - pick.plot.x);
        const next = r === null ? null : { first: r.first, last: r.last };
        if (next?.first !== pr.brush?.first || next?.last !== pr.brush?.last) {
          pr.brush = next;
          this.redraw();
        }
      }
    }
    const hit = pick === null ? null : histHit(pick, p);
    if (hit === null) {
      this.hoverEnd(pick);
      return;
    }
    if (this.hoverSource === 'pointer' && sameSeg(hit, this.hover)) return;
    this.hover = hit;
    this.hoverSource = 'pointer';
    if (pick !== null) this.emitHover(pick, hit, 'pointer');
    this.redraw();
  }

  /** The pointer left every segment or the chart: the keyboard focus's hover returns. */
  hoverEnd(pick: HistPick | null): void {
    if (this.hoverSource !== 'pointer') return;
    if (this.focused && this.focus !== null && pick !== null) {
      this.markFocus(pick);
      return;
    }
    this.clearHover();
  }

  /** One null `hover` if a segment was hovered. */
  clearHover(): void {
    if (this.hover === null) return;
    this.hover = null;
    this.hoverSource = null;
    this.emit('hover', null);
    this.redraw();
  }

  /** A press: only the left button without a modifier selects or brushes; true when it can. */
  down(e: PointerEvent, p: Point): boolean {
    this.press = null;
    if (e.button !== 0 || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return false;
    this.press = { pointerId: e.pointerId, x0: p.x, y0: p.y, travel: 0, brush: null };
    return true;
  }

  /** A release: a click selects the segment under `p` (null: none); a drag is a value brush. */
  up(pick: HistPick | null, pointerId: number, p: Point): void {
    const pr = this.press;
    if (pr === null || pointerId !== pr.pointerId) return;
    this.press = null;
    if (pr.brush !== null) this.redraw();
    if (pick === null) return;
    const travel = Math.max(pr.travel, Math.hypot(p.x - pr.x0, p.y - pr.y0));
    if (travel >= DRAG_MIN_PX) {
      const r = brushBins(pick.frame, pick.layout, pr.x0 - pick.plot.x, p.x - pick.plot.x);
      if (r !== null) this.emit('select', { source: 'pointer', item: xRangeItem(r) });
      return;
    }
    const hit = histHit(pick, p);
    this.emit('select', {
      source: 'pointer',
      item: hit === null ? null : itemOf(pick, hit),
    });
  }

  /** `pointercancel`, `lostpointercapture`: the press ends with nothing selected. */
  cancel(): void {
    if (this.press?.brush != null) this.redraw();
    this.press = null;
  }

  /** The key target gained focus: the focus starts at the first bin, the top drawn segment. */
  focusIn(pick: HistPick | null): void {
    this.focused = true;
    if (pick === null || binsOf(pick) === 0) return;
    this.focus = clampSeg(pick, this.focus ?? { index: 0, group: topGroup(pick, 0) });
    this.markFocus(pick);
  }

  /** The key target lost focus: the focus, anchor and a keyboard hover are dropped. */
  blur(): void {
    this.focused = false;
    const had = this.focus !== null || this.keyBrush !== null;
    this.focus = null;
    this.anchor = null;
    this.keyBrush = null;
    if (this.hoverSource === 'keyboard') this.clearHover();
    if (had) this.redraw();
  }

  /** A keydown on the key target (T21-015 keys): handled keys are prevented. */
  key(e: KeyboardEvent, pick: HistPick | null): void {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Escape') {
      this.anchor = null;
      if (this.keyBrush !== null) {
        this.keyBrush = null;
        this.redraw();
      }
      return;
    }
    const k = pick === null ? 0 : binsOf(pick);
    if (pick === null || k === 0) return;
    const f = this.focus ?? { index: 0, group: topGroup(pick, 0) };
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      this.focus = f;
      this.emit('select', { source: 'keyboard', item: itemOf(pick, f) });
      return;
    }
    const groups = pick.frame.groups.length;
    let next: Seg;
    if (NEXT.has(e.key)) next = { index: f.index + 1, group: f.group };
    else if (PREV.has(e.key)) next = { index: f.index - 1, group: f.group };
    else if (e.key === 'Home') next = { index: 0, group: f.group };
    else if (e.key === 'End') next = { index: k - 1, group: f.group };
    else if (e.key === 'ArrowUp' && !e.shiftKey) next = { index: f.index, group: f.group + 1 };
    else if (e.key === 'ArrowDown' && !e.shiftKey) next = { index: f.index, group: f.group - 1 };
    else return;
    e.preventDefault();
    next = clampSeg(pick, next, groups);
    const horizontal = e.key !== 'ArrowUp' && e.key !== 'ArrowDown';
    if (e.shiftKey && horizontal) this.anchor ??= f.index;
    else this.anchor = null;
    this.focus = next;
    this.keyBrush = null;
    this.markFocus(pick);
    const a = this.anchor;
    if (e.shiftKey && horizontal && a !== null) {
      const first = Math.min(a, next.index);
      const last = Math.max(a, next.index);
      this.keyBrush = { first, last };
      const fr = pick.frame;
      this.emit('select', {
        source: 'keyboard',
        item: xRangeItem({
          first,
          last,
          from: fr.edges[first] ?? NaN,
          to: fr.edges[last + 1] ?? NaN,
        }),
      });
      this.redraw();
    }
  }

  /** New data: the anchor and any hover go; the focus is clamped once laid out (`laidOut`). */
  newData(): void {
    this.anchor = null;
    this.keyBrush = null;
    this.clearHover();
  }

  /** The layer was drawn: while focused, the focus is clamped and its keyboard hover kept. */
  laidOut(pick: HistPick | null): void {
    if (!this.focused) return;
    if (pick === null || binsOf(pick) === 0) {
      this.focus = null;
      this.anchor = null;
      return;
    }
    this.focus = clampSeg(pick, this.focus ?? { index: 0, group: topGroup(pick, 0) });
    if (this.hover === null) this.markFocus(pick);
  }

  dispose(): void {
    this.scan?.abort();
    this.scan = null;
    this.hover = null;
    this.hoverSource = null;
    this.press = null;
    this.focus = null;
    this.anchor = null;
    this.focused = false;
  }

  private markFocus(pick: HistPick): void {
    const f = this.focus;
    if (f === null) return;
    this.hover = f;
    this.hoverSource = 'keyboard';
    this.emitHover(pick, f, 'keyboard');
    this.redraw();
  }

  private emitHover(pick: HistPick, s: Seg, source: 'pointer' | 'keyboard'): void {
    const r = segmentRect(pick, s.index, s.group) ?? columnRect(pick, s.index);
    const ev: BinHoverEvent = {
      source,
      tMs: null,
      xCss: r.x + r.width / 2,
      yCss: r.y,
      rows: [],
      item: itemOf(pick, s),
    };
    this.emit('hover', ev);
  }
}

function sameSeg(a: Seg | null, b: Seg | null): boolean {
  return a !== null && b !== null && a.index === b.index && a.group === b.group;
}

function binsOf(pick: HistPick): number {
  return pick.frame.edges.length - 1;
}

/** The top drawn group with a count in bin `b`, else the first group. */
function topGroup(pick: HistPick, b: number): number {
  const f = pick.frame;
  const k = binsOf(pick);
  for (let g = f.groups.length - 1; g >= 0; g--) if ((f.counts[g * k + b] ?? 0) > 0) return g;
  return 0;
}

function clampSeg(pick: HistPick, s: Seg, groups = pick.frame.groups.length): Seg {
  const k = binsOf(pick);
  return {
    index: Math.min(k - 1, Math.max(0, s.index)),
    group: Math.min(Math.max(0, groups - 1), Math.max(0, s.group)),
  };
}

function itemOf(pick: HistPick, s: Seg): Extract<HoverItem, { kind: 'bin' }> {
  return binHoverItem(pick.frame, s.index, s.group, {
    mode: pick.spec.groupMode,
    cumulative: pick.spec.cumulative,
  });
}

function xRangeItem(r: {
  readonly first: number;
  readonly last: number;
  readonly from: number;
  readonly to: number;
}): Extract<HoverItem, { kind: 'xRange' }> {
  return { kind: 'xRange', first: r.first, last: r.last, from: r.from, to: r.to };
}
