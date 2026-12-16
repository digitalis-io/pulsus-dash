/**
 * Dedupe (T26-021, T26-022; #372): the shown list as a sequence of rows handed from stage to stage
 * (T26-020), and the dedupe stage over it. Two consecutive rows are duplicates when they have the
 * same level, the same role (both hits or both context), no gap between them and lines equal under
 * the mode (`sameLine`, which walks both strings and makes none). A group is a maximal run of
 * duplicates and shows as its first row with the count; dedupe never reorders rows or joins rows
 * across a gap. `DedupeIndex` holds the groups and steps in bounded slices: over the held rows it
 * follows appended, re-fetched and evicted pages; over a derived sequence it continues while the
 * sequence only grows and rebuilds when it changes.
 */
import type { LogBuffer } from './logBuffer';

export type DedupeMode = 'off' | 'exact' | 'numbers' | 'signature';
/** The Dedupe choices in menu order (T26-025). */
export const DEDUPE_MODES: readonly DedupeMode[] = ['off', 'exact', 'numbers', 'signature'];

/** A URL or saved value as a mode: anything else is `off`. */
export function dedupeModeOf(v: string | null | undefined): DedupeMode {
  return v === 'exact' || v === 'numbers' || v === 'signature' ? v : 'off';
}

/** What a stage hands to the next (T26 §5.4). */
export interface ShownSequence {
  readonly length: number;
  ordAt(i: number): number;
  /** True for every row without context. */
  hitAt(i: number): boolean;
  /** Held rows skipped before row i, 0 if none. */
  gapBefore(i: number): number;
  /** Lines row i represents (1 before dedupe). */
  countAt(i: number): number;
  /** Row i stands for held ordinal `ord` (its own, or one its dedupe group folds); absent: only
   *  `ordAt(i)`. */
  holds?(i: number, ord: number): boolean;
  /** What the rows are read from: the buffer for the held rows, else an array. A sequence of the
   *  same source and a greater length has only appended rows. */
  readonly source: object;
}

const ONE = (): number => 1;
const HIT = (): boolean => true;
const NO_GAP = (): number => 0;

/** Every held row, row i = ordinal `firstOrd + i` (read when made). */
export function heldSequence(b: LogBuffer): ShownSequence {
  const first = b.firstOrd;
  return {
    length: b.endOrd - first,
    ordAt: (i) => first + i,
    hitAt: HIT,
    gapBefore: NO_GAP,
    countAt: ONE,
    source: b,
  };
}

/** The first `n` of `ords` (ascending held ordinals, the matches of Filter lines). */
export function matchSequence(ords: ArrayLike<number>, n: number): ShownSequence {
  return {
    length: Math.max(0, Math.min(n, ords.length)),
    ordAt: (i) => ords[i] ?? -1,
    hitAt: HIT,
    gapBefore: NO_GAP,
    countAt: ONE,
    source: ords,
  };
}

// ---- sameLine ------------------------------------------------------------------------------

const isAsciiDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;

/** JavaScript's `\s`: the white space a run of which Signature reads as one space. */
function isSpace(c: number): boolean {
  if (c <= 0x20) return c === 0x20 || (c >= 0x09 && c <= 0x0d);
  if (c < 0xa0) return false;
  return (
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

const LETTER_OR_DIGIT = /^[\p{L}\p{N}]$/u;
/** BMP characters by class, filled on first sight: 0 unknown, 1 letter or digit, 2 neither. */
const bmpClass = new Uint8Array(0x10000);
/** Astral characters by class, filled on first sight. */
const astralClass = new Map<number, boolean>();

/** `\p{L}` or `\p{N}`: ASCII by range; any other character by a regex once, then cached. */
function isLetterOrDigit(cp: number): boolean {
  if (cp < 0x80) {
    return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
  }
  if (cp < 0x10000) {
    let k = bmpClass[cp] ?? 0;
    if (k === 0) {
      k = LETTER_OR_DIGIT.test(String.fromCharCode(cp)) ? 1 : 2;
      bmpClass[cp] = k;
    }
    return k === 1;
  }
  let v = astralClass.get(cp);
  if (v === undefined) {
    v = LETTER_OR_DIGIT.test(String.fromCodePoint(cp));
    astralClass.set(cp, v);
  }
  return v;
}

/** The code point at `i` of `s` (a lone surrogate as itself). */
function codePointAt(s: string, i: number): number {
  const c = s.charCodeAt(i);
  if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
    const d = s.charCodeAt(i + 1);
    if (d >= 0xdc00 && d <= 0xdfff) return ((c - 0xd800) << 10) + (d - 0xdc00) + 0x10000;
  }
  return c;
}

function sameNumbers(a: string, b: string): boolean {
  const n = a.length;
  const m = b.length;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(j);
    if (isAsciiDigit(x) && isAsciiDigit(y)) {
      // A maximal run of ASCII digits reads as one token on each side.
      while (i < n && isAsciiDigit(a.charCodeAt(i))) i += 1;
      while (j < m && isAsciiDigit(b.charCodeAt(j))) j += 1;
      continue;
    }
    if (x !== y) return false;
    i += 1;
    j += 1;
  }
  return i === n && j === m;
}

/** Positions after the last unit read by `nextSignature`, one per side. */
const after = new Int32Array(2);

/**
 * The next unit of `s` from `pos` read for Signature (letters and digits dropped, a run of white
 * space between kept characters one space): writes the position after it to `after[side]` and
 * returns the UTF-16 unit (32 for a run of white space), or −1 at the end.
 */
function nextSignature(s: string, pos: number, side: 0 | 1): number {
  const n = s.length;
  let i = pos;
  let space = false;
  while (i < n) {
    const cp = codePointAt(s, i);
    if (isSpace(cp)) {
      space = true;
      i += 1;
    } else if (isLetterOrDigit(cp)) {
      i += cp >= 0x10000 ? 2 : 1;
    } else if (space) {
      after[side] = i;
      return 0x20;
    } else {
      // An astral character that is neither compares unit by unit, as the text does.
      after[side] = i + 1;
      return s.charCodeAt(i);
    }
  }
  after[side] = n;
  return space ? 0x20 : -1;
}

function sameSignature(a: string, b: string): boolean {
  let i = 0;
  let j = 0;
  for (;;) {
    const x = nextSignature(a, i, 0);
    const y = nextSignature(b, j, 1);
    if (x !== y) return false;
    if (x === -1) return true;
    i = after[0] ?? a.length;
    j = after[1] ?? b.length;
  }
}

/**
 * T26-021: whether two lines are equal under `mode`: Exact the same UTF-16 text; Numbers with each
 * maximal run of ASCII digits read as one token; Signature with every letter and digit (`\p{L}`,
 * `\p{N}`) removed and each run of white space read as one space. Walks both strings and makes no
 * string (a character outside ASCII is classified once, then cached).
 */
export function sameLine(mode: Exclude<DedupeMode, 'off'>, a: string, b: string): boolean {
  if (a === b) return true;
  switch (mode) {
    case 'exact':
      return false;
    case 'numbers':
      return sameNumbers(a, b);
    case 'signature':
      return sameSignature(a, b);
  }
}

// ---- DedupeIndex ---------------------------------------------------------------------------

/**
 * The groups over a sequence (T26-022). Over the held rows (`heldSequence`) the groups are kept by
 * ordinal: an appended page extends the last group, a re-fetched head page joins the first, and an
 * evicted page drops or trims its groups (a group partly evicted keeps its held rows). Over any
 * other sequence the groups are kept by row: rows appended to the same source continue the scan,
 * any other change rebuilds it.
 */
export class DedupeIndex {
  /** Group starts: held ordinals (held input) or input rows (derived input), ascending. */
  private starts: number[] = [];
  private counts: number[] = [];
  /** Held input: the scanned ordinals [from, to). Derived input: the rows [0, to) scanned. */
  private from = 0;
  private to = 0;
  private source: object | null = null;
  private input: ShownSequence | null = null;
  private held = false;
  private done = false;
  private changes = 0;
  /** The input lines the groups represent. */
  private lines = 0;

  constructor(readonly mode: Exclude<DedupeMode, 'off'>) {}

  /** Input lines folded away: the lines scanned less the groups. */
  get hidden(): number {
    return this.lines - this.starts.length;
  }

  /** Counts every change of the groups or of `complete` (a render key). */
  get version(): number {
    return this.changes;
  }

  /** The last step scanned the whole input. */
  get complete(): boolean {
    return this.done;
  }

  /**
   * Follows `input`, then scans at most `rows` unscanned rows: appended rows first, then rows
   * before the scanned range (a re-fetched head page). True when all is scanned.
   */
  step(buffer: LogBuffer, input: ShownSequence, rows: number): boolean {
    const wasDone = this.done;
    if (input.source === buffer) this.stepHeld(buffer, rows);
    else this.stepDerived(buffer, input, rows);
    this.input = input;
    if (this.done !== wasDone) this.changes += 1;
    return this.done;
  }

  private restart(source: object, held: boolean, from: number): void {
    if (this.starts.length > 0 || this.to !== this.from) this.changes += 1;
    this.starts = [];
    this.counts = [];
    this.lines = 0;
    this.source = source;
    this.held = held;
    this.from = from;
    this.to = from;
  }

  /** Held ordinals a and a + 1 are duplicates: the same level and equal lines. */
  private dupHeld(buffer: LogBuffer, a: number): boolean {
    if (buffer.levelAt(a) !== buffer.levelAt(a + 1)) return false;
    return sameLine(this.mode, buffer.lineAt(a) ?? '', buffer.lineAt(a + 1) ?? '');
  }

  private stepHeld(buffer: LogBuffer, rows: number): void {
    const first = buffer.firstOrd;
    const end = buffer.endOrd;
    if (!this.held || this.source !== buffer || this.to <= first || this.from >= end) {
      this.restart(buffer, true, first);
    }
    // Evicted at the head: drop the groups before `first`, trim the one across it.
    if (this.from < first) {
      let k = 0;
      while (k < this.starts.length && (this.starts[k] ?? 0) + (this.counts[k] ?? 0) <= first) {
        k += 1;
      }
      if (k > 0) {
        this.starts = this.starts.slice(k);
        this.counts = this.counts.slice(k);
      }
      const s0 = this.starts[0];
      if (s0 !== undefined && s0 < first) {
        this.counts[0] = (this.counts[0] ?? 0) - (first - s0);
        this.starts[0] = first;
      }
      this.lines -= first - this.from;
      this.from = first;
      this.changes += 1;
    }
    // Evicted at the tail: drop the groups from `end` on, trim the one across it.
    if (this.to > end) {
      let k = this.starts.length;
      while (k > 0 && (this.starts[k - 1] ?? 0) >= end) k -= 1;
      if (k < this.starts.length) {
        this.starts = this.starts.slice(0, k);
        this.counts = this.counts.slice(0, k);
      }
      const last = this.starts.length - 1;
      const s = this.starts[last];
      if (s !== undefined && s + (this.counts[last] ?? 0) > end) this.counts[last] = end - s;
      this.lines -= this.to - end;
      this.to = end;
      this.changes += 1;
    }
    let budget = rows;
    // Appended rows: each extends the last group or starts one.
    if (this.to < end && budget > 0) {
      const to = Math.min(end, this.to + budget);
      const starts = this.starts;
      const counts = this.counts;
      for (let o = this.to; o < to; o += 1) {
        const last = starts.length - 1;
        if (last >= 0 && o > this.from && this.dupHeld(buffer, o - 1)) {
          counts[last] = (counts[last] ?? 0) + 1;
        } else {
          starts.push(o);
          counts.push(1);
        }
      }
      budget -= to - this.to;
      this.lines += to - this.to;
      this.to = to;
      this.changes += 1;
    }
    // A re-fetched head page: its groups, the last joined to the first group when duplicates.
    if (this.from > first && budget > 0) {
      const from = Math.max(first, this.from - budget);
      const starts: number[] = [];
      const counts: number[] = [];
      for (let o = from; o < this.from; o += 1) {
        const last = starts.length - 1;
        if (last >= 0 && this.dupHeld(buffer, o - 1)) counts[last] = (counts[last] ?? 0) + 1;
        else {
          starts.push(o);
          counts.push(1);
        }
      }
      const tail = starts.length - 1;
      if (tail >= 0 && this.starts.length > 0 && this.dupHeld(buffer, this.from - 1)) {
        this.counts[0] = (this.counts[0] ?? 0) + (counts[tail] ?? 0);
        this.starts[0] = starts[tail] ?? from;
        starts.pop();
        counts.pop();
      }
      this.starts = starts.concat(this.starts);
      this.counts = counts.concat(this.counts);
      this.lines += this.from - from;
      this.from = from;
      this.changes += 1;
    }
    this.done = this.from === first && this.to === end;
  }

  private stepDerived(buffer: LogBuffer, input: ShownSequence, rows: number): void {
    const n = input.length;
    if (this.held || this.source !== input.source || n < this.to) {
      this.restart(input.source, false, 0);
    }
    const to = Math.min(n, this.to + Math.max(0, rows));
    const starts = this.starts;
    const counts = this.counts;
    for (let i = this.to; i < to; i += 1) {
      const last = starts.length - 1;
      const c = input.countAt(i);
      if (last >= 0 && this.dupDerived(buffer, input, i)) counts[last] = (counts[last] ?? 0) + c;
      else {
        starts.push(i);
        counts.push(c);
      }
      this.lines += c;
    }
    if (to > this.to) this.changes += 1;
    this.to = to;
    this.done = this.to === n;
  }

  /** Rows i − 1 and i of a derived input are duplicates: the same role, no gap, the same level
   *  and equal lines. */
  private dupDerived(buffer: LogBuffer, input: ShownSequence, i: number): boolean {
    if (input.gapBefore(i) !== 0 || input.hitAt(i) !== input.hitAt(i - 1)) return false;
    const a = input.ordAt(i - 1);
    const b = input.ordAt(i);
    if (buffer.levelAt(a) !== buffer.levelAt(b)) return false;
    return sameLine(this.mode, buffer.lineAt(a) ?? '', buffer.lineAt(b) ?? '');
  }

  /** `view()` while the group arrays are the same: appends keep it, so a list keyed by it does
   *  not lay out every row again on each published step. */
  private viewOf: { starts: number[]; held: boolean; seq: ShownSequence } | null = null;

  /** The groups as a sequence: each group's first row, with the lines it represents. The same
   *  object while groups are only appended or extended (its `length` follows them). */
  view(): ShownSequence {
    const starts = this.starts;
    const held = this.held || this.input === null;
    const hit = this.viewOf;
    if (hit !== null && hit.starts === starts && hit.held === held) return hit.seq;
    // Read through `this`: the arrays are replaced only with a new view, the input on every step.
    const counts = (): number[] => this.counts;
    const countAt = (g: number): number => counts()[g] ?? 1;
    const inputRow = (g: number): number => starts[g] ?? -1;
    const seq: ShownSequence = held
      ? {
          get length() {
            return starts.length;
          },
          ordAt: (g) => starts[g] ?? -1,
          hitAt: HIT,
          gapBefore: NO_GAP,
          countAt,
          // A group over the held rows is a run of ordinals.
          holds: (g, ord) => {
            const s0 = starts[g];
            return s0 !== undefined && ord >= s0 && ord < s0 + countAt(g);
          },
          source: starts,
        }
      : {
          get length() {
            return starts.length;
          },
          ordAt: (g) => this.input?.ordAt(inputRow(g)) ?? -1,
          hitAt: (g) => this.input?.hitAt(inputRow(g)) ?? true,
          gapBefore: (g) => this.input?.gapBefore(inputRow(g)) ?? 0,
          countAt,
          // A group over a derived input is the input rows up to the next group's first: their
          // ordinals ascend but need not be contiguous (a filter or context skips rows).
          holds: (g, ord) => {
            const input = this.input;
            if (input === null || g < 0 || g >= starts.length) return false;
            let lo = inputRow(g);
            let hi = (g + 1 < starts.length ? inputRow(g + 1) : this.to) - 1;
            while (lo <= hi) {
              const mid = (lo + hi) >>> 1;
              const o = input.ordAt(mid);
              if (o === ord) return true;
              if (o < ord) lo = mid + 1;
              else hi = mid - 1;
            }
            return false;
          },
          source: starts,
        };
    this.viewOf = { starts, held, seq };
    return seq;
  }
}
