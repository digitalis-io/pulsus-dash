/**
 * The loaded source's index (T26-044, T26-052; #377 §3.2, §4.1): the templates of a pager's held
 * rows, with each template's total and 60 bins over the pager's window. Per held page it keeps one
 * `Uint32Array` of codes `id × 64 + bin` (4 bytes a row; `id = max` for Other), so an evicted page
 * is subtracted without its lines and a re-fetched one is added again. A slot's total is the
 * reference count of its held rows: at 0 the slot is freed (its key and bins dropped, the template
 * reported by `takeFreed`) and reused, and the held pages with Other rows are rescanned in page
 * order, before new rows, so Other templates take the freed slots. `step` works in slices of at
 * most `rows` rows (scanned or rescanned). Main thread; in the lazy `PatternList` chunk.
 */
import type { LogBuffer } from './logBuffer';
import { templateOf } from './templates';

export const PATTERN_MAX = 10_000;
export const SPARK_BINS = 60;
/** Codes per id: a bin in the low 6 bits. */
const BIN_SHIFT = 6;
const BIN_MASK = 63;

export interface PatternWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

export interface IndexedPattern {
  readonly id: number;
  readonly template: string;
  readonly total: number;
  /** 60 bins; live: the index updates them in place. */
  readonly bins: Uint32Array;
}

/** What is known of a held page k. */
interface PageCodes {
  readonly k: number;
  readonly fingerprint: string;
  readonly count: number;
  readonly codes: Uint32Array;
  /** Rows [0, scanned) have codes. */
  scanned: number;
  /** Rows of Other among them. */
  otherRows: number;
  /** The rescan's next row, while the page is queued. */
  rescanAt: number;
}

/** The bin of `tsNs` (T26-042): ⌊(ms − from) × 60 / (to − from)⌋, clamped to 0…59. */
export function binOf(tsNs: bigint, w: PatternWindow): number {
  const span = w.toMs - w.fromMs;
  if (!(span > 0)) return 0;
  const b = Math.floor(((Number(tsNs) / 1e6 - w.fromMs) * SPARK_BINS) / span);
  return b < 0 ? 0 : b >= SPARK_BINS ? SPARK_BINS - 1 : b;
}

export class PatternIndex {
  private readonly max: number;
  private readonly ids = new Map<string, number>();
  /** Per slot: its template, or null while free. */
  private readonly templates: (string | null)[] = [];
  private readonly totals: number[] = [];
  private readonly bins: Uint32Array[] = [];
  /** Freed slots, reused last in, first out. */
  private readonly free: number[] = [];
  private freed: string[] = [];
  private readonly pages = new Map<number, PageCodes>();
  /** Pages queued for the Other rescan. */
  private readonly rescan = new Set<number>();
  /** A slot was freed: queue every page with Other rows at the next step. */
  private rescanAll = false;
  private next = 0;
  private otherRows = 0;
  private lineCount = 0;
  private bytes = 0;
  private done = false;
  private v = 0;
  private list: { readonly v: number; readonly rows: readonly IndexedPattern[] } | null = null;

  constructor(max: number = PATTERN_MAX) {
    this.max = max;
  }

  /** Lines of templates past `max`. */
  get other(): number {
    return this.otherRows;
  }

  /** Indexed lines: Σ totals + other. */
  get lines(): number {
    return this.lineCount;
  }

  /** Every held page scanned, no rescan queued (as of the last step or prune). */
  get complete(): boolean {
    return this.done;
  }

  /** +1 on every change. */
  get version(): number {
    return this.v;
  }

  /** Σ codes.byteLength: 4 bytes per held row (T26-052). */
  get heldBytes(): number {
    return this.bytes;
  }

  /** Prunes, then rescans and scans at most `rows` rows; true when complete. */
  step(buffer: LogBuffer, window: PatternWindow, rows: number): boolean {
    let changed = this.pruneHeld(buffer);
    let budget = rows;
    if (this.rescanAll) {
      this.rescanAll = false;
      for (const p of this.pages.values()) {
        if (p.otherRows === 0) continue;
        p.rescanAt = 0;
        this.rescan.add(p.k);
      }
    }
    if (this.rescan.size > 0 && budget > 0) {
      changed = true;
      budget = this.rescanOther(buffer, budget);
    }
    const n = buffer.heldPageCount;
    for (let i = 0; i < n && budget > 0; i += 1) {
      const held = buffer.heldPage(i);
      if (held === null) break;
      let p = this.pages.get(held.k);
      if (p === undefined) {
        p = {
          k: held.k,
          fingerprint: held.fingerprint,
          count: held.count,
          codes: new Uint32Array(held.count),
          scanned: 0,
          otherRows: 0,
          rescanAt: 0,
        };
        this.pages.set(held.k, p);
        this.bytes += p.codes.byteLength;
        changed = true;
      }
      if (p.scanned >= p.count) continue;
      changed = true;
      const { lines, tsNs } = held.frame;
      while (p.scanned < p.count && budget > 0) {
        const r = p.scanned;
        p.scanned += 1;
        budget -= 1;
        const id = this.allocate(templateOf(lines[r] ?? ''));
        const bin = binOf(tsNs[r] ?? 0n, window);
        p.codes[r] = (id << BIN_SHIFT) | bin;
        this.lineCount += 1;
        if (id === this.max) {
          this.otherRows += 1;
          p.otherRows += 1;
        } else this.add(id, bin);
      }
    }
    const done = this.rescan.size === 0 && this.allScanned(buffer);
    if (done !== this.done) changed = true;
    this.done = done;
    if (changed) this.v += 1;
    return done;
  }

  /** Subtracts the pages no longer held (evicted, or held with another fingerprint or count). */
  prune(buffer: LogBuffer): void {
    const changed = this.pruneHeld(buffer);
    // A held page without codes, or a rescan to do, is work left.
    const done = this.done && !this.rescanAll && this.pages.size === buffer.heldPageCount;
    if (changed || done !== this.done) {
      this.done = done;
      this.v += 1;
    }
  }

  /** The live slots in id order (the same array until the next change). */
  patterns(): readonly IndexedPattern[] {
    if (this.list?.v === this.v) return this.list.rows;
    const rows: IndexedPattern[] = [];
    for (let id = 0; id < this.next; id += 1) {
      const template = this.templates[id];
      const bins = this.bins[id];
      if (template === null || template === undefined || bins === undefined) continue;
      rows.push({ id, template, total: this.totals[id] ?? 0, bins });
    }
    this.list = { v: this.v, rows };
    return rows;
  }

  /** The templates whose slot was freed since the last call. */
  takeFreed(): string[] {
    const f = this.freed;
    this.freed = [];
    return f;
  }

  private allScanned(buffer: LogBuffer): boolean {
    const n = buffer.heldPageCount;
    if (this.pages.size !== n) return false;
    for (let i = 0; i < n; i += 1) {
      const held = buffer.heldPage(i);
      const p = held === null ? undefined : this.pages.get(held.k);
      if (p === undefined || p.scanned < p.count) return false;
    }
    return true;
  }

  private pruneHeld(buffer: LogBuffer): boolean {
    let changed = false;
    const head = buffer.headPage;
    for (const [k, p] of this.pages) {
      const held = buffer.heldPage(k - head);
      if (
        held !== null &&
        held.k === k &&
        held.fingerprint === p.fingerprint &&
        held.count === p.count
      ) {
        continue;
      }
      for (let r = 0; r < p.scanned; r += 1) this.subtract(p.codes[r] ?? 0);
      this.bytes -= p.codes.byteLength;
      this.pages.delete(k);
      this.rescan.delete(k);
      changed = true;
    }
    return changed;
  }

  /** The queued pages head → tail: each Other row whose template gets a slot moves to it. */
  private rescanOther(buffer: LogBuffer, rows: number): number {
    let budget = rows;
    const head = buffer.headPage;
    for (const k of [...this.rescan].sort((a, b) => a - b)) {
      const p = this.pages.get(k);
      const held = buffer.heldPage(k - head);
      if (p === undefined || held === null) {
        this.rescan.delete(k);
        continue;
      }
      const lines = held.frame.lines;
      while (p.rescanAt < p.scanned && budget > 0) {
        const r = p.rescanAt;
        p.rescanAt += 1;
        budget -= 1;
        const code = p.codes[r] ?? 0;
        if (code >>> BIN_SHIFT !== this.max) continue;
        const id = this.allocate(templateOf(lines[r] ?? ''));
        if (id === this.max) continue;
        const bin = code & BIN_MASK;
        p.codes[r] = (id << BIN_SHIFT) | bin;
        p.otherRows -= 1;
        this.otherRows -= 1;
        this.add(id, bin);
      }
      if (p.rescanAt < p.scanned) break;
      this.rescan.delete(k);
    }
    return budget;
  }

  /** The template's slot: its own, a freed one, a new one while under `max`, else `max` (Other). */
  private allocate(template: string): number {
    const known = this.ids.get(template);
    if (known !== undefined) return known;
    let id = this.free.pop();
    if (id === undefined) {
      if (this.next >= this.max) return this.max;
      id = this.next;
      this.next += 1;
    }
    this.ids.set(template, id);
    this.templates[id] = template;
    this.totals[id] = 0;
    if (this.bins[id] === undefined) this.bins[id] = new Uint32Array(SPARK_BINS);
    return id;
  }

  private add(id: number, bin: number): void {
    this.totals[id] = (this.totals[id] ?? 0) + 1;
    const b = this.bins[id];
    if (b !== undefined) b[bin] = (b[bin] ?? 0) + 1;
  }

  private subtract(code: number): void {
    const id = code >>> BIN_SHIFT;
    this.lineCount -= 1;
    if (id === this.max) {
      this.otherRows -= 1;
      return;
    }
    const total = (this.totals[id] ?? 0) - 1;
    this.totals[id] = total;
    const b = this.bins[id];
    const bin = code & BIN_MASK;
    if (b !== undefined) b[bin] = (b[bin] ?? 0) - 1;
    if (total === 0) this.release(id);
  }

  private release(id: number): void {
    const template = this.templates[id];
    if (template === null || template === undefined) return;
    this.ids.delete(template);
    this.templates[id] = null;
    this.bins[id]?.fill(0);
    this.free.push(id);
    this.freed.push(template);
    if (this.otherRows > 0) this.rescanAll = true;
  }
}
