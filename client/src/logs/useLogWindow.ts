/**
 * The log list's window (T26-060, T26-061, T26-064, T26-067; #379): the list's own position over
 * its index space, the rows laid out around it and a pool of row elements keyed by slot
 * (`index mod pool`), painted through CSSOM (T08-023): each row's `top` from row `first`'s, and the
 * row layer's `translateY(−above − offset)`. React renders only when `[first, end)` changes; a move
 * within it writes the transform. Rows marked `data-log-measure` are measured by one shared
 * `ResizeObserver` per list into `measuredPx` (by ordinal), which replaces their estimate; a
 * change lays the list out again in the next frame, so a row above the top moves nothing on
 * screen. Main thread only.
 */
import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import { useLogScroll, type FrameSample, type LogScroll, type LogScrollHost } from './useLogScroll';
import {
  OVERSCAN,
  endPos,
  fractionOf,
  layoutRows,
  movePos,
  posAtFraction,
  shiftForEviction,
  type RowHeights,
  type ScrollPos,
} from './viewport';

/** What the list shows, after each move (the minimap's box, the scrollbar's thumb). */
export interface LogView {
  /** The row fraction at the top: `index + offset / height`. */
  readonly top: number;
  /** Rows in view. */
  readonly visible: number;
  /** The first and the last visible index. */
  readonly first: number;
  readonly last: number;
  /** `fractionOf` the position and of the end position (T26-065). */
  readonly fraction: number;
  readonly fractionEnd: number;
  /** Rows in the index space (the tail sentinel or footer not counted). */
  readonly n: number;
}

export interface LogWindowSpec {
  /** Estimated heights; a measured row's height replaces its estimate. */
  readonly heights: RowHeights;
  readonly ordAt: (i: number) => number | 'head' | 'tail';
  /** Rows marked `data-log-measure` are measured (wrap, Prettify JSON). */
  readonly measured: boolean;
  /** A change drops every measurement (the estimate rule changed: wrap, prettify, columns). */
  readonly measureKey?: string;
  /** Input is handled (false: the list is hidden or inert; its position is kept). */
  readonly enabled: boolean;
  /** Counters of the index space's changes before the top (T26-066): `removed` rows evicted
   *  before it (a head page landing: fewer), applied as `shiftForEviction` at the next commit,
   *  with motion running on; a new `resets` starts at the first row, still. */
  readonly shift?: { readonly removed: number; readonly resets: number };
  readonly onView: (v: LogView) => void;
  readonly onFrame?: (s: FrameSample) => void;
}

export interface LogWindow {
  /** The rows mounted: `[first, end)`, React state. */
  readonly window: { readonly first: number; readonly end: number };
  /** Row elements: a row's key is `index mod pool`. */
  readonly pool: number;
  readonly viewportRef: (el: HTMLDivElement | null) => void;
  readonly layerRef: RefObject<HTMLDivElement | null>;
  /** On each row element: measured rows are observed while mounted. */
  readonly rowRef: (el: HTMLDivElement | null) => (() => void) | undefined;
  pos(): ScrollPos;
  /** Sets the position, clamped; motion running keeps running (an eviction's shift). */
  setPos(p: ScrollPos): void;
  /** Moves `dy` px at once. */
  scrollBy(dy: number): void;
  scrollToFraction(f: number): void;
  /** One viewport less a row, gliding. */
  pageBy(dir: 1 | -1): void;
  /** Brings row `i` fully into view at once. */
  ensureVisible(i: number): void;
  stop(): void;
  /** The viewport's and its rows' keys (T26-064): on the viewport's `onKeyDown`, after the
   *  rows' own handlers. */
  onKey(e: ReactKeyboardEvent<HTMLElement>): void;
  /** Drops a row's measured height (a tree opened or closed). */
  forget(ord: number): void;
}

const ROW_PX = 24;
const ZERO: ScrollPos = { index: 0, offset: 0 };

type Layout = ReturnType<typeof layoutRows>;
type Win = { readonly first: number; readonly end: number };

const sameWin = (a: Win, l: Win): boolean => a.first === l.first && a.end === l.end;

/** The window's state and its moves: main thread, outside React's renders. */
class WindowEngine implements RowHeights {
  pos: ScrollPos = ZERO;
  /** The viewport height the pool was made for. */
  vp = 0;
  private win: Win = { first: 0, end: 0 };
  private readonly measuredPx = new Map<number, number>();
  private measureKey: string | undefined;
  private ro: ResizeObserver | null = null;
  private observed = new WeakMap<Element, string>();
  private readonly tops = new WeakMap<Element, number>();
  private last: Layout | null = null;
  /** The ordinals measurements were last pruned to: `[lo, hi]`. */
  private kept = { lo: 0, hi: -1 };
  private removed: number;
  private resets: number;
  private scroll: LogScroll | null = null;

  constructor(
    private readonly spec: RefObject<LogWindowSpec>,
    private readonly layer: RefObject<HTMLDivElement | null>,
    private readonly setWin: (w: Win) => void,
  ) {
    this.measureKey = spec.current.measureKey;
    this.removed = spec.current.shift?.removed ?? 0;
    this.resets = spec.current.shift?.resets ?? 0;
  }

  // RowHeights: the estimates, with measured heights in their place while measuring.
  get length(): number {
    return this.spec.current.heights.length;
  }
  get uniformPx(): number | undefined {
    const s = this.spec.current;
    return s.measured && this.measuredPx.size > 0 ? undefined : s.heights.uniformPx;
  }
  heightAt(i: number): number {
    const s = this.spec.current;
    if (s.measured && this.measuredPx.size > 0) {
      const o = s.ordAt(i);
      if (typeof o === 'number') {
        const px = this.measuredPx.get(o);
        if (px !== undefined) return px;
      }
    }
    return s.heights.heightAt(i);
  }

  bind(scroll: LogScroll): void {
    this.scroll = scroll;
  }

  /** Writes the layout: each mounted row's `top` (where it changed), the layer's transform, the
   *  position's attributes, then the view. */
  private paint(l: Layout): void {
    this.last = l;
    const layer = this.layer.current;
    if (layer === null) return;
    const p = this.pos;
    layer.style.transform = `translateY(${String(-(l.above + p.offset))}px)`;
    for (const el of layer.children) {
      if (!(el instanceof HTMLElement)) continue;
      const top = l.tops[Number(el.dataset['index']) - l.first];
      if (top === undefined || this.tops.get(el) === top) continue;
      el.style.top = `${String(top)}px`;
      this.tops.set(el, top);
    }
    const viewport = layer.closest<HTMLElement>('[data-log-scroller]');
    if (viewport !== null) {
      viewport.dataset['logIndex'] = String(p.index);
      viewport.dataset['logOffset'] = String(Math.round(p.offset * 1000) / 1000);
    }
    // The last visible row: the last whose top is above the viewport's bottom.
    const bottom = l.above + p.offset + this.vp;
    let last = p.index;
    while ((l.tops[last + 1 - l.first] ?? Infinity) < bottom) last += 1;
    const n = this.length;
    const hp = this.heightAt(p.index);
    this.spec.current.onView({
      top: p.index + (hp > 0 ? p.offset / hp : 0),
      visible: Math.max(1, Math.min(last, n - 1) - p.index + 1),
      first: p.index,
      last,
      fraction: fractionOf(p, this),
      fractionEnd: fractionOf(endPos(this, this.vp), this),
      n,
    });
  }

  /** Lays the list out at `pos`: a new window renders (at once in a frame), else it paints. */
  private apply(sync: boolean): void {
    const l = layoutRows(this.pos, this.vp, this);
    if (!sameWin(this.win, l)) {
      const next = { first: l.first, end: l.end };
      this.win = next;
      if (sync) {
        flushSync(() => {
          this.setWin(next);
        });
        return;
      }
      this.setWin(next);
    }
    this.paint(l);
  }

  private clamp(p: ScrollPos): ScrollPos {
    const n = this.length;
    let q = { index: Math.min(Math.max(Math.round(p.index), 0), n), offset: Math.max(0, p.offset) };
    // An anchor row that shrank below its offset hands it on to the rows below.
    while (q.index < n && this.heightAt(q.index) > 0 && q.offset >= this.heightAt(q.index)) {
      q = { index: q.index + 1, offset: q.offset - this.heightAt(q.index) };
    }
    return movePos(q, 0, this, this.vp).pos;
  }

  /** After a key from a row: focus the first row (Home), the last (End), else the first fully
   *  visible one, without scrolling (T26-064). */
  private focusRow(k: 'Home' | 'End' | 'page'): void {
    const layer = this.layer.current;
    const l = this.last;
    if (layer === null || l === null) return;
    const rows = [...layer.querySelectorAll<HTMLElement>(':scope > [data-log-row]')].sort(
      (a, b) => Number(a.dataset['index']) - Number(b.dataset['index']),
    );
    const y = (el: HTMLElement): number =>
      (l.tops[Number(el.dataset['index']) - l.first] ?? 0) - l.above - this.pos.offset;
    const row =
      k === 'Home' ? rows[0] : k === 'End' ? rows.at(-1) : rows.find((el) => y(el) >= -0.5);
    row?.focus({ preventScroll: true });
  }

  readonly host: LogScrollHost = {
    move: (dy) => {
      const r = movePos(this.clamp(this.pos), dy, this, this.vp);
      this.pos = r.pos;
      this.apply(true);
      return r.moved;
    },
    canMove: (s) => {
      const p = this.pos;
      if (s < 0) return p.index > 0 || p.offset > 0;
      const e = endPos(this, this.vp);
      return p.index < e.index || (p.index === e.index && p.offset < e.offset);
    },
    viewportPx: () => this.vp,
    afterKeyNav: (k) => {
      this.focusRow(k);
    },
  };

  /** A measured row is observed; a slot showing another row is observed again, so its first
   *  notification measures it. */
  private observe(el: Element, force = false): void {
    const ro = this.ro;
    if (ro === null || !(el instanceof HTMLElement)) return;
    const seen = this.observed.get(el);
    if (el.dataset['logMeasure'] === undefined) {
      if (seen !== undefined) {
        ro.unobserve(el);
        this.observed.delete(el);
      }
      return;
    }
    const ord = el.dataset['ord'] ?? '';
    if (seen === ord && !force) return;
    if (seen !== undefined) ro.unobserve(el);
    ro.observe(el);
    this.observed.set(el, ord);
  }

  /** Each commit: the spec's measuring and shift, then the layout. */
  commit(vp: number): void {
    const spec = this.spec.current;
    this.vp = vp;
    const layer = this.layer.current;
    if (spec.measureKey !== this.measureKey) {
      this.measureKey = spec.measureKey;
      this.measuredPx.clear();
      if (layer !== null) for (const el of layer.children) this.observe(el, true);
    }
    if (layer !== null && this.ro !== null) for (const el of layer.children) this.observe(el);
    const sh = spec.shift;
    if (sh !== undefined && sh.resets !== this.resets) {
      this.resets = sh.resets;
      this.removed = sh.removed;
      this.scroll?.stop();
      this.pos = ZERO;
    } else if (sh !== undefined && sh.removed !== this.removed) {
      this.pos = shiftForEviction(this.pos, sh.removed - this.removed);
      this.removed = sh.removed;
    }
    this.prune();
    this.pos = this.clamp(this.pos);
    this.apply(false);
  }

  /** Drops the measurements of rows no longer in the index space (evicted, or past a shrunken
   *  list), so `measuredPx` stays bounded by the rows held. Ordinals ascend with the index. */
  private prune(): void {
    const m = this.measuredPx;
    const s = this.spec.current;
    const n = this.length;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < Math.min(n, 2); i += 1) {
      const o = s.ordAt(i);
      if (typeof o === 'number') {
        lo = o;
        break;
      }
    }
    for (let i = n - 1; i >= Math.max(0, n - 2); i -= 1) {
      const o = s.ordAt(i);
      if (typeof o === 'number') {
        hi = o;
        break;
      }
    }
    if (lo === this.kept.lo && hi === this.kept.hi) return;
    this.kept = { lo, hi };
    if (m.size === 0) return;
    for (const o of m.keys()) if (o < lo || o > hi) m.delete(o);
  }

  /** One ResizeObserver for the list's measured rows (T26-061); absent: rows keep estimates. */
  measure(on: boolean): (() => void) | undefined {
    if (!on || typeof ResizeObserver === 'undefined') {
      this.measuredPx.clear();
      return undefined;
    }
    const ro = new ResizeObserver((entries) => {
      let changed = false;
      for (const e of entries) {
        const el = e.target;
        if (!(el instanceof HTMLElement) || el.dataset['logMeasure'] === undefined) continue;
        const ord = Number(el.dataset['ord']);
        if (!Number.isFinite(ord)) continue;
        const box = (e.borderBoxSize as readonly ResizeObserverSize[] | undefined)?.[0];
        const px = Math.max(ROW_PX, Math.round(box?.blockSize ?? e.contentRect.height));
        if (this.measuredPx.get(ord) === px) continue;
        this.measuredPx.set(ord, px);
        changed = true;
      }
      // The next frame lays the list out on the new heights (T26-061).
      if (changed) this.scroll?.jumpBy(0);
    });
    this.ro = ro;
    this.observed = new WeakMap();
    const layer = this.layer.current;
    if (layer !== null) for (const el of layer.children) this.observe(el);
    return () => {
      ro.disconnect();
      if (this.ro === ro) this.ro = null;
      this.measuredPx.clear();
    };
  }

  readonly rowRef = (el: HTMLDivElement | null): (() => void) | undefined => {
    if (el === null) return undefined;
    this.observe(el);
    return () => {
      this.ro?.unobserve(el);
      this.observed.delete(el);
      this.tops.delete(el);
    };
  };

  readonly setPos = (p: ScrollPos): void => {
    this.pos = this.clamp(p);
    this.apply(false);
  };

  readonly scrollBy = (dy: number): void => {
    this.pos = movePos(this.clamp(this.pos), dy, this, this.vp).pos;
    this.apply(false);
  };

  readonly scrollToFraction = (f: number): void => {
    this.setPos(posAtFraction(f, this, this.vp));
  };

  readonly pageBy = (dir: 1 | -1): void => {
    this.scroll?.glideBy(dir * Math.max(ROW_PX, this.vp - ROW_PX));
  };

  readonly ensureVisible = (i: number): void => {
    const p = this.pos;
    if (i < p.index || (i === p.index && p.offset > 0)) {
      this.setPos({ index: i, offset: 0 });
      return;
    }
    let bottom = -p.offset;
    for (let k = p.index; k <= i; k += 1) bottom += this.heightAt(k);
    if (bottom > this.vp) this.scrollBy(bottom - this.vp);
  };

  readonly forget = (ord: number): void => {
    this.measuredPx.delete(ord);
    const el = this.layer.current?.querySelector(`:scope > [data-ord="${String(ord)}"]`);
    if (el != null) this.observe(el, true);
  };

  readonly onKey = (e: ReactKeyboardEvent<HTMLElement>): void => {
    const scroll = this.scroll;
    if (scroll === null || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const t = e.target as HTMLElement;
    const fromRow = t !== e.currentTarget && t.hasAttribute('data-log-row');
    if (t !== e.currentTarget && !fromRow) return;
    const page = Math.max(ROW_PX, this.vp - ROW_PX);
    const after = (k: 'Home' | 'End' | 'page') =>
      fromRow
        ? () => {
            this.focusRow(k);
          }
        : undefined;
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        // A row moves its own focus (T25-005).
        if (fromRow) return;
        scroll.jumpBy(e.key === 'ArrowDown' ? ROW_PX : -ROW_PX);
        break;
      case 'PageDown':
      case 'PageUp':
        scroll.glideBy(e.key === 'PageDown' ? page : -page, after('page'));
        break;
      case ' ':
        scroll.glideBy(e.shiftKey ? -page : page, after('page'));
        break;
      case 'Home':
      case 'End': {
        const k = e.key;
        const target = k === 'Home' ? ZERO : endPos(this, this.vp);
        const sign = k === 'Home' ? -1 : 1;
        const near = movePos(this.clamp(this.pos), sign * 2 * this.vp, this, this.vp);
        scroll.stop();
        if (near.pos.index === target.index && near.pos.offset === target.offset) {
          scroll.glideBy(near.moved, after(k));
        } else {
          // Far away: a viewport short of it at once, then a glide (T26-064).
          const short = movePos(target, -sign * this.vp, this, this.vp);
          this.setPos(short.pos);
          scroll.glideBy(-short.moved, after(k));
        }
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  };
}

export function useLogWindow(spec: LogWindowSpec): LogWindow {
  const specRef = useRef(spec);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [vpEl, setVpEl] = useState<HTMLDivElement | null>(null);
  const [vp, setVp] = useState(0);
  const [win, setWin] = useState<Win>({ first: 0, end: 0 });
  const [e] = useState(() => new WindowEngine(specRef, layerRef, setWin));
  const hostRef = useRef(e.host);
  const scroll = useLogScroll(vpEl, hostRef, {
    enabled: spec.enabled,
    ...(spec.onFrame === undefined ? {} : { onFrame: spec.onFrame }),
  });
  const pool = Math.ceil(vp / ROW_PX) + 2 * OVERSCAN + 2;

  // The latest spec, then this commit's measuring, shift and layout.
  useLayoutEffect(() => {
    specRef.current = spec;
    e.bind(scroll);
    e.commit(vp);
  });
  const measured = spec.measured;
  useLayoutEffect(() => e.measure(measured), [e, measured]);
  // The viewport's height, now and on every resize: the pool follows it.
  useLayoutEffect(() => {
    if (vpEl === null) return undefined;
    const read = (): void => {
      setVp(vpEl.clientHeight);
    };
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(read);
    ro.observe(vpEl);
    return () => {
      ro.disconnect();
    };
  }, [vpEl]);

  return {
    window: win,
    pool,
    viewportRef: setVpEl,
    layerRef,
    rowRef: e.rowRef,
    pos: () => e.pos,
    setPos: e.setPos,
    scrollBy: e.scrollBy,
    scrollToFraction: e.scrollToFraction,
    pageBy: e.pageBy,
    ensureVisible: e.ensureVisible,
    stop: () => {
      scroll.stop();
    },
    onKey: e.onKey,
    forget: e.forget,
  };
}
