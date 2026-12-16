/**
 * The client log buffer (plan #66 Part B §3.2, §4.3; PRF-020): a run's log lines as whole pages,
 * each holding the decoder's columns by reference, at most `MAX_ENTRIES` entries and
 * `MAX_TEXT_UNITS` UTF-16 code units of line text. Every entry has an ordinal, its position in
 * the run's page order, which never changes. The buffer keeps the cursor chain of every page it
 * has accepted, also after the page is evicted, so a page evicted at the far end is fetched again
 * with the same request and checked against what was seen (count, returned cursor and content
 * fingerprint): a mismatch is drift and changes nothing.
 */
import { LOG_LEVELS, type LogFrame, type LogStreamInfo } from '../data/logFrame';
import { JSON_MAX_UNITS, PRETTY_MAX_LINES } from './structured';

export const MAX_ENTRIES = 1_000_000;
/** Line text held, in UTF-16 code units (Q3: about 256 MiB). */
export const MAX_TEXT_UNITS = 2 ** 27;

const ERROR = LOG_LEVELS.indexOf('error');
const CRITICAL = LOG_LEVELS.indexOf('critical');
/** An error row (T26-002): level `error` or `critical`. */
const isError = (level: number): boolean => level === ERROR || level === CRITICAL;

/** Per held page: `p[r]` = errors among rows [0, r); 16-bit while a page fits (pages are at most
 *  5 000 rows, T26 §5.1). */
type ErrPrefix = Uint16Array | Uint32Array;

/** Ordinals [from, to): positions in the run's page order. */
export interface OrdRange {
  readonly from: number;
  readonly to: number;
}

export interface LogRow {
  readonly ord: number;
  readonly tsNs: bigint;
  /** Index into LOG_LEVELS. */
  readonly level: number;
  readonly line: string;
  readonly stream: LogStreamInfo;
  /** The row's structured metadata, or null (the Inspector, #192). */
  readonly metadata: Readonly<Record<string, string>> | null;
  /** The row's parsed fields, or null (the Inspector, #192). */
  readonly parsed: Readonly<Record<string, string>> | null;
  /** Wrap width units: per code point, tab 8, U+1100 and above 2, LF 0, else 1. */
  readonly wrapUnits: number;
  /** LF count. Both computed per page on accept, in the fingerprint's pass. */
  readonly breaks: number;
}

/** One `kind: 'streams'` answer, as the pager hands it over. */
export interface PageResult {
  readonly frame: LogFrame;
  readonly cursor: string | null;
}

export type AcceptOutcome = 'first' | 'appended' | 'prepended' | 'drift' | 'stale';

export interface BufferCaps {
  readonly entries?: number;
  readonly textUnits?: number;
}

/** What is known of page k after its first accept: kept for the life of the run. */
interface PageRecord {
  readonly firstOrd: number;
  readonly count: number;
  readonly fingerprint: string;
  /** The cursor page k returned: the request cursor of page k + 1, or null at the end. */
  readonly next: string | null;
}

/** What a reader may see of a held page (the loaded patterns' index, #377): no copy. */
export interface HeldPageInfo {
  readonly k: number;
  readonly firstOrd: number;
  readonly count: number;
  /** `pageFingerprint` of the frame, from the accept pass. */
  readonly fingerprint: string;
  readonly frame: LogFrame;
}

/** A held page: the frame's columns by reference and the per-row wrap measures. */
interface HeldPage extends HeldPageInfo {
  readonly textUnits: number;
  readonly wrapUnits: Uint32Array;
  readonly breaks: Uint32Array;
  readonly errPrefix: ErrPrefix;
  /** Per row: the printed lines of Prettify JSON (`prettyLineCount`), 0 when not a candidate. */
  readonly pretty: Uint8Array;
}

/** One pass over a page: fingerprint, text units, wrap measures, the error prefix and the
 *  pretty-line counts (T26-011: no second pass). */
interface Scanned {
  readonly fingerprint: string;
  readonly textUnits: number;
  readonly wrapUnits: Uint32Array;
  readonly breaks: Uint32Array;
  readonly errPrefix: ErrPrefix;
  readonly pretty: Uint8Array;
}

const hex8 = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');

/** The fingerprint hash: two 32-bit lanes over UTF-16 code units (seed 0). */
class Hasher {
  h1 = 0xdeadbeef;
  h2 = 0x41c6ce57;

  unit(c: number): void {
    this.h1 = Math.imul(this.h1 ^ c, 2654435761);
    this.h2 = Math.imul(this.h2 ^ c, 1597334677);
  }

  text(s: string): void {
    for (let i = 0; i < s.length; i += 1) this.unit(s.charCodeAt(i));
  }

  digest(): string {
    let h1 = this.h1;
    let h2 = this.h2;
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return hex8(h2) + hex8(h1);
  }
}

function scan(frame: LogFrame, measure: boolean): Scanned {
  const n = frame.lines.length;
  const h = new Hasher();
  const wrapUnits = new Uint32Array(measure ? n : 0);
  const breaks = new Uint32Array(measure ? n : 0);
  const m = measure ? n + 1 : 0;
  const errPrefix = n < 0xffff ? new Uint16Array(m) : new Uint32Array(m);
  const pretty = new Uint8Array(measure ? n : 0);
  let errors = 0;
  let textUnits = 0;
  for (let r = 0; r < n; r += 1) {
    const line = frame.lines[r] ?? '';
    if (measure) {
      errPrefix[r] = errors;
      if (isError(frame.levels[r] ?? 0)) errors += 1;
    }
    h.text(String(frame.tsNs[r] ?? 0n));
    h.unit(0);
    h.text(frame.streams[frame.streamIndex[r] ?? 0]?.key ?? '');
    h.unit(0);
    h.text(String(frame.levels[r] ?? 0));
    h.unit(0);
    let units = 0;
    let lf = 0;
    // `prettyLineCount` in the same pass (T26-009): 0 undecided, 1 a JSON candidate, −1 not.
    let cand = measure && line.length <= JSON_MAX_UNITS ? 0 : -1;
    let commas = 0;
    let containers = 0;
    let inString = false;
    let escaped = false;
    let pending = false;
    for (let i = 0; i < line.length; i += 1) {
      const c = line.charCodeAt(i);
      h.unit(c);
      if (cand >= 0) {
        const ws = c === 32 || c === 9 || c === 10 || c === 13;
        if (cand === 0 && !ws) cand = c === 0x7b || c === 0x5b ? 1 : -1;
        if (cand === 1) {
          if (inString) {
            if (escaped) escaped = false;
            else if (c === 0x5c) escaped = true;
            else if (c === 0x22) inString = false;
          } else if (!ws) {
            if (pending) {
              pending = false;
              if (c !== 0x7d && c !== 0x5d) containers += 1;
            }
            if (c === 0x22) inString = true;
            else if (c === 0x2c) commas += 1;
            else if (c === 0x7b || c === 0x5b) pending = true;
          }
        }
      }
      if (c === 10) lf += 1;
      else if (c === 9) units += 8;
      else if (c >= 0x1100) {
        units += 2;
        // A surrogate pair is one code point.
        if (c <= 0xdbff && c >= 0xd800) {
          const d = line.charCodeAt(i + 1);
          if (d >= 0xdc00 && d <= 0xdfff) {
            i += 1;
            h.unit(d);
          }
        }
      } else units += 1;
    }
    h.unit(1);
    textUnits += line.length;
    if (measure) {
      wrapUnits[r] = units;
      breaks[r] = lf;
      if (cand === 1) pretty[r] = Math.min(PRETTY_MAX_LINES, 1 + commas + 2 * containers);
    }
  }
  if (measure) errPrefix[n] = errors;
  return { fingerprint: h.digest(), textUnits, wrapUnits, breaks, errPrefix, pretty };
}

/** An upper bound of a wrapped row's lines at `perLine` monospace columns: min(100, ceil(2 ×
 *  wrapUnits / perLine) + 1 + breaks). (A line ends early only when the next word does not fit, so
 *  a line and the next word together exceed perLine: at most 2·units/perLine + 1 lines per LF-free
 *  run.) Measured rows are therefore not taller than estimated, except for glyphs wider than two
 *  columns (hardPx catches those, §4.5). */
export function wrapLines(row: Pick<LogRow, 'wrapUnits' | 'breaks'>, perLine: number): number {
  return Math.min(100, Math.ceil((2 * row.wrapUnits) / Math.max(1, perLine)) + 1 + row.breaks);
}

/**
 * A row's lines before it is measured (T26-009): unwrapped one, or the printed lines `pretty`
 * (`LogBuffer.prettyLinesAt`) of a prettified row; wrapped the wrap bound (`wrapLines`), plus the
 * printed line breaks of a prettified row, at most 100.
 */
export function lineRowsOf(
  row: { readonly wrapUnits: number; readonly breaks: number },
  pretty: number,
  wrap: boolean,
  perLine: number,
): number {
  if (!wrap) return pretty > 0 ? pretty : 1;
  const lines = wrapLines(row, perLine);
  return pretty > 0 ? Math.min(PRETTY_MAX_LINES, lines + pretty - 1) : lines;
}

/** 16 hex digits over the page's rows in page order: for each row the UTF-16 code units of
 *  `${tsNs}\u0000${streams[streamIndex].key}\u0000${level}\u0000${line}\u0001`, hashed with two
 *  32-bit lanes (seed 0). Recorded for every page on its first accept and compared on every
 *  re-fetch (§4.3). */
export function pageFingerprint(frame: LogFrame): string {
  return scan(frame, false).fingerprint;
}

export class LogBuffer {
  private readonly capEntries: number;
  private readonly capText: number;
  private readonly records: PageRecord[] = [];
  /** Held pages in page order: consecutive page indexes. */
  private readonly held: HeldPage[] = [];
  private entries = 0;
  private text = 0;

  constructor(caps: BufferCaps = {}) {
    this.capEntries = caps.entries ?? MAX_ENTRIES;
    this.capText = caps.textUnits ?? MAX_TEXT_UNITS;
  }

  /** Held ordinals [firstOrd, endOrd); both 0 when nothing is held. */
  get firstOrd(): number {
    return this.held[0]?.firstOrd ?? 0;
  }

  get endOrd(): number {
    const last = this.held.at(-1);
    return last === undefined ? 0 : last.firstOrd + last.count;
  }

  get length(): number {
    return this.entries;
  }

  get textUnits(): number {
    return this.text;
  }

  /** Held page indexes [headPage, tailPage). */
  get headPage(): number {
    return this.held[0]?.k ?? 0;
  }

  get tailPage(): number {
    const last = this.held.at(-1);
    return last === undefined ? 0 : last.k + 1;
  }

  /** Held pages: `heldPage(i)` for i in [0, heldPageCount). */
  get heldPageCount(): number {
    return this.held.length;
  }

  /** Held page `headPage + i` itself (no allocation); null outside the held pages. */
  heldPage(i: number): HeldPageInfo | null {
    return this.held[i] ?? null;
  }

  /** Pages accepted at least once: 0 … knownPages − 1. */
  get knownPages(): number {
    return this.records.length;
  }

  /** The last known page answered without a cursor. */
  get exhausted(): boolean {
    return this.records.at(-1)?.next === null;
  }

  /** Entries of the whole run once exhausted, else null. */
  get total(): number | null {
    const last = this.records.at(-1);
    return last?.next === null ? last.firstOrd + last.count : null;
  }

  /** The request cursor of page k: null for page 0; undefined while page k is unreachable. */
  cursorOf(k: number): string | null | undefined {
    if (k === 0) return null;
    if (k < 0 || k > this.records.length) return undefined;
    return this.records[k - 1]?.next ?? undefined;
  }

  /** A held page has a row of stream `key` (the selection's relevance, T25-006). */
  hasStream(key: string): boolean {
    return this.held.some((p) => p.frame.streams.some((s) => s.key === key));
  }

  /** O(log pages). Null outside [firstOrd, endOrd). */
  rowAt(ord: number): LogRow | null {
    const held = this.held;
    let lo = 0;
    let hi = held.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const p = held[mid];
      if (p === undefined) return null;
      if (ord < p.firstOrd) hi = mid - 1;
      else if (ord >= p.firstOrd + p.count) lo = mid + 1;
      else {
        const r = ord - p.firstOrd;
        const f = p.frame;
        const stream = f.streams[f.streamIndex[r] ?? 0];
        if (stream === undefined) return null;
        return {
          ord,
          tsNs: f.tsNs[r] ?? 0n,
          level: f.levels[r] ?? 0,
          line: f.lines[r] ?? '',
          stream,
          metadata: f.metadata[r] ?? null,
          parsed: f.parsed[r] ?? null,
          wrapUnits: p.wrapUnits[r] ?? 0,
          breaks: p.breaks[r] ?? 0,
        };
      }
    }
    return null;
  }

  /**
   * Calls `visit(ord, line)` for every held row in [from, to) in ordinal order, without making a
   * row object (the line filter's scan, #288). Ordinals outside the held range are skipped.
   */
  forEachLine(from: number, to: number, visit: (ord: number, line: string) => void): void {
    for (const p of this.held) {
      const end = p.firstOrd + p.count;
      if (end <= from) continue;
      if (p.firstOrd >= to) return;
      const lines = p.frame.lines;
      const hi = Math.min(to, end) - p.firstOrd;
      for (let r = Math.max(from, p.firstOrd) - p.firstOrd; r < hi; r += 1) {
        visit(p.firstOrd + r, lines[r] ?? '');
      }
    }
  }

  /** A held row's line without making a row object; null outside the held range. */
  lineAt(ord: number): string | null {
    const p = this.pageOf(ord);
    return p === null ? null : (p.frame.lines[ord - p.firstOrd] ?? null);
  }

  /** The level code of a held row without making a row object; −1 outside the held range. */
  levelAt(ord: number): number {
    const p = this.pageOf(ord);
    return p === null ? -1 : (p.frame.levels[ord - p.firstOrd] ?? -1);
  }

  /** Errors (level `error` or `critical`) among the held rows [from, to) (T26-002): from the
   *  pages' prefix arrays, O(log pages + pages spanned), no per-row work. */
  errorsIn(from: number, to: number): number {
    const held = this.held;
    let i = this.pageIndexAtOrAfter(from);
    let n = 0;
    for (; i < held.length; i += 1) {
      const p = held[i];
      if (p === undefined || p.firstOrd >= to) break;
      const r0 = Math.max(from, p.firstOrd) - p.firstOrd;
      const r1 = Math.min(to, p.firstOrd + p.count) - p.firstOrd;
      if (r1 > r0) n += (p.errPrefix[r1] ?? 0) - (p.errPrefix[r0] ?? 0);
    }
    return n;
  }

  /** The first error ordinal ≥ `from` (dir 1) or the last ≤ `from` (dir −1); null when none.
   *  Pages without one are skipped; inside a page the prefix array is searched. */
  nextError(from: number, dir: 1 | -1): number | null {
    const held = this.held;
    if (dir === 1) {
      for (let i = this.pageIndexAtOrAfter(from); i < held.length; i += 1) {
        const p = held[i];
        if (p === undefined) break;
        const r0 = Math.max(from, p.firstOrd) - p.firstOrd;
        const base = p.errPrefix[r0] ?? 0;
        if ((p.errPrefix[p.count] ?? 0) === base) continue;
        // The least r ≥ r0 with prefix[r + 1] > base.
        let lo = r0;
        let hi = p.count - 1;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if ((p.errPrefix[mid + 1] ?? 0) > base) hi = mid;
          else lo = mid + 1;
        }
        return p.firstOrd + lo;
      }
      return null;
    }
    let i = this.pageIndexAtOrAfter(from);
    if ((held[i]?.firstOrd ?? Infinity) > from) i -= 1;
    for (; i >= 0; i -= 1) {
      const p = held[i];
      if (p === undefined) break;
      const r1 = Math.min(from - p.firstOrd + 1, p.count);
      const top = p.errPrefix[r1] ?? 0;
      if (top === 0) continue;
      // The greatest r < r1 with prefix[r] < top: row r is that error.
      let lo = 0;
      let hi = r1 - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if ((p.errPrefix[mid] ?? 0) < top) lo = mid;
        else hi = mid - 1;
      }
      return p.firstOrd + lo;
    }
    return null;
  }

  /** The index of the held page holding `ord`, else of the first page after it (held.length when
   *  none). */
  private pageIndexAtOrAfter(ord: number): number {
    const held = this.held;
    let lo = 0;
    let hi = held.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const p = held[mid];
      if (p === undefined || p.firstOrd + p.count > ord) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  /** The printed lines of Prettify JSON for a held row (T26-009), from the accept pass: 0 when the
   *  line is not a JSON candidate (or outside the held range), else 1 to 100. */
  prettyLinesAt(ord: number): number {
    const p = this.pageOf(ord);
    return p === null ? 0 : (p.pretty[ord - p.firstOrd] ?? 0);
  }

  /** `lineRowsOf` of a held row (its lines before it is measured, T26-009); 1 outside the held
   *  range. */
  lineRowsAt(ord: number, wrap: boolean, prettify: boolean, perLine: number): number {
    const p = this.pageOf(ord);
    if (p === null) return 1;
    const r = ord - p.firstOrd;
    const pretty = prettify ? (p.pretty[r] ?? 0) : 0;
    if (!wrap) return pretty > 0 ? pretty : 1;
    return lineRowsOf(
      { wrapUnits: p.wrapUnits[r] ?? 0, breaks: p.breaks[r] ?? 0 },
      pretty,
      true,
      perLine,
    );
  }

  /** `wrapLines` of a held row without making a row object; 1 outside the held range. */
  wrapLinesAt(ord: number, perLine: number): number {
    const p = this.pageOf(ord);
    if (p === null) return 1;
    const r = ord - p.firstOrd;
    return wrapLines({ wrapUnits: p.wrapUnits[r] ?? 0, breaks: p.breaks[r] ?? 0 }, perLine);
  }

  private pageOf(ord: number): HeldPage | null {
    const held = this.held;
    let lo = 0;
    let hi = held.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const p = held[mid];
      if (p === undefined) return null;
      if (ord < p.firstOrd) hi = mid - 1;
      else if (ord >= p.firstOrd + p.count) lo = mid + 1;
      else return p;
    }
    return null;
  }

  /** §4.3. `protect`: ordinals the view shows; their pages are not evicted. */
  accept(k: number, page: PageResult, protect: OrdRange | null): AcceptOutcome {
    const known = this.records.length;
    if (this.held.length === 0) {
      if (known !== 0 || k !== 0) return 'stale';
      const s = scan(page.frame, true);
      this.records.push(record(0, page, s));
      this.hold(heldOf(0, 0, page, s), 'tail');
      return 'first';
    }
    const tail = this.tailPage;
    if (k === tail && k === known) {
      if (this.cursorOf(k) === undefined) return 'stale';
      const s = scan(page.frame, true);
      const firstOrd = this.endOrd;
      this.records.push(record(firstOrd, page, s));
      this.hold(heldOf(k, firstOrd, page, s), 'tail');
      this.evict('head', protect);
      return 'appended';
    }
    if (k !== tail && k !== this.headPage - 1) return 'stale';
    const rec = this.records[k];
    if (rec === undefined) return 'stale';
    const s = scan(page.frame, true);
    if (
      page.frame.lines.length !== rec.count ||
      page.cursor !== rec.next ||
      s.fingerprint !== rec.fingerprint
    ) {
      return 'drift';
    }
    const at = k === tail ? 'tail' : 'head';
    this.hold(heldOf(k, rec.firstOrd, page, s), at);
    this.evict(at === 'tail' ? 'head' : 'tail', protect);
    return at === 'tail' ? 'appended' : 'prepended';
  }

  private hold(p: HeldPage, at: 'head' | 'tail'): void {
    if (at === 'tail') this.held.push(p);
    else this.held.unshift(p);
    this.entries += p.count;
    this.text += p.textUnits;
  }

  /** Drops pages at `end` while over a cap; never the page just added, never a protected page. */
  private evict(end: 'head' | 'tail', protect: OrdRange | null): void {
    while ((this.entries > this.capEntries || this.text > this.capText) && this.held.length > 1) {
      const p = end === 'head' ? this.held[0] : this.held.at(-1);
      if (p === undefined) return;
      const shown =
        protect !== null &&
        p.count > 0 &&
        p.firstOrd < protect.to &&
        protect.from < p.firstOrd + p.count;
      if (shown) return;
      if (end === 'head') this.held.shift();
      else this.held.pop();
      this.entries -= p.count;
      this.text -= p.textUnits;
    }
  }
}

function record(firstOrd: number, page: PageResult, s: Scanned): PageRecord {
  return {
    firstOrd,
    count: page.frame.lines.length,
    fingerprint: s.fingerprint,
    next: page.cursor,
  };
}

function heldOf(k: number, firstOrd: number, page: PageResult, s: Scanned): HeldPage {
  return {
    k,
    firstOrd,
    count: page.frame.lines.length,
    fingerprint: s.fingerprint,
    frame: page.frame,
    textUnits: s.textUnits,
    wrapUnits: s.wrapUnits,
    breaks: s.breaks,
    errPrefix: s.errPrefix,
    pretty: s.pretty,
  };
}
