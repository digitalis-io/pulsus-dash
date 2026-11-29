/**
 * The line filter (#288): a literal, case-insensitive substring over the held lines, applied in
 * the browser only (the panel's query is unchanged). `LineFilterIndex` keeps the ordinals of the
 * held rows that match, in page order, and scans the held range incrementally in bounded steps:
 * an appended or re-fetched page is scanned on the next step, an evicted page's matches are
 * dropped, and a narrower text refines the previous matches instead of scanning again.
 */
import type { LogBuffer } from './logBuffer';

/** The field's `maxLength`. */
export const FILTER_MAX_LENGTH = 200;
/** A narrower text refines at most this many previous matches at once; more scan again. */
export const REFINE_MAX = 50_000;

export interface LineMatcher {
  /** The text as typed. */
  readonly text: string;
  /** `text` in lower case: what `narrows` compares. */
  readonly lower: string;
  readonly test: (line: string) => boolean;
}

const SPECIAL = /[\\^$.*+?()[\]{}|/-]/g;

/** Null for the empty text (no filter); else a literal substring match that ignores case. */
export function lineMatcher(text: string): LineMatcher | null {
  if (text === '') return null;
  const lower = text.toLowerCase();
  // Without a cased character a plain `includes` is the same match, and faster.
  if (lower === text.toUpperCase()) return { text, lower, test: (l) => l.includes(text) };
  const re = new RegExp(text.replace(SPECIAL, '\\$&'), 'i');
  return { text, lower, test: (l) => re.test(l) };
}

/** Every line `next` matches is matched by `prev` too. */
export function narrows(prev: LineMatcher, next: LineMatcher): boolean {
  return next.lower.includes(prev.lower);
}

export class LineFilterIndex {
  private matches: number[] = [];
  /** The scanned ordinals [from, to), within the held range after each step. */
  private from = 0;
  private to = 0;
  private started = false;
  private done = false;
  private changes = 0;

  constructor(readonly matcher: LineMatcher) {}

  /**
   * An index for `matcher` from `prev`'s: when `matcher` narrows `prev.matcher` and `prev` holds
   * at most `REFINE_MAX` matches, those are tested again and the scanned range is kept; else a
   * new, unscanned index.
   */
  static refine(prev: LineFilterIndex, matcher: LineMatcher, buffer: LogBuffer): LineFilterIndex {
    const next = new LineFilterIndex(matcher);
    if (!prev.started || prev.matches.length > REFINE_MAX || !narrows(prev.matcher, matcher)) {
      return next;
    }
    for (const ord of prev.matches) {
      const line = buffer.lineAt(ord);
      if (line !== null && matcher.test(line)) next.matches.push(ord);
    }
    next.from = prev.from;
    next.to = prev.to;
    next.started = true;
    next.done = prev.done;
    return next;
  }

  /** The matching held ordinals, ascending. Appends keep the array; any other change replaces it. */
  get ords(): readonly number[] {
    return this.matches;
  }

  /** The last step scanned the whole held range. */
  get complete(): boolean {
    return this.done;
  }

  /** Held rows scanned. */
  get scanned(): number {
    return this.to - this.from;
  }

  /** Counts every change of `ords` or `complete` (a render key). */
  get version(): number {
    return this.changes;
  }

  /**
   * Follows the buffer's held range, then scans at most `rows` unscanned rows: the tail first,
   * then rows before the scanned range (a re-fetched head page). True when all is scanned.
   */
  step(buffer: LogBuffer, rows: number): boolean {
    const first = buffer.firstOrd;
    const end = buffer.endOrd;
    const before = { n: this.matches.length, done: this.done, arr: this.matches };
    if (!this.started || this.to <= first || this.from >= end || this.from === this.to) {
      this.started = true;
      if (this.matches.length > 0) this.matches = [];
      this.from = first;
      this.to = first;
    }
    if (this.from < first) {
      let i = 0;
      while (i < this.matches.length && (this.matches[i] ?? 0) < first) i += 1;
      if (i > 0) this.matches = this.matches.slice(i);
      this.from = first;
    }
    if (this.to > end) {
      let i = this.matches.length;
      while (i > 0 && (this.matches[i - 1] ?? 0) >= end) i -= 1;
      if (i < this.matches.length) this.matches = this.matches.slice(0, i);
      this.to = end;
    }
    let budget = rows;
    const test = this.matcher.test;
    if (this.to < end && budget > 0) {
      const to = Math.min(end, this.to + budget);
      const out = this.matches;
      buffer.forEachLine(this.to, to, (ord, line) => {
        if (test(line)) out.push(ord);
      });
      budget -= to - this.to;
      this.to = to;
    }
    if (this.from > first && budget > 0) {
      const from = Math.max(first, this.from - budget);
      const head: number[] = [];
      buffer.forEachLine(from, this.from, (ord, line) => {
        if (test(line)) head.push(ord);
      });
      if (head.length > 0) this.matches = head.concat(this.matches);
      this.from = from;
    }
    this.done = this.from === first && this.to === end;
    if (
      before.arr !== this.matches ||
      before.n !== this.matches.length ||
      before.done !== this.done
    ) {
      this.changes += 1;
    }
    return this.done;
  }
}
