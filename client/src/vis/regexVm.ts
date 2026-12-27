/**
 * The browser's portable regex matcher (#421; T28-002, T28 §7): the patterns of a field override's
 * `regex` matcher, compiled to a Thompson program and run by a Pike VM over code points, so every
 * match is linear in the subject (O(program × subject)) with no backtracking. The platform `RegExp`
 * is never used: a stored pattern is a viewer's input, and a backtracking engine could stall the
 * main thread on it.
 *
 * `compileRegex` parses the grammar of the portable subset (R1 to R6 of `fields.ts`
 * `portableRegexIssue`, as the server's `portableRegexIssue`): literals, the escapes `\d \D \w \W
 * \t \f \v` and escaped punctuation; `.` (any code point); classes `[…]` and `[^…]` of characters,
 * ranges and `\d \w`, read as the server's parser reads them; groups `(…)` and `(?:…)`; `|`; the
 * quantifiers `? * + {n} {n,} {n,m}`, optionally lazy (the same for a full match); `^` and `$` as
 * the start and end. Anything else is null, as the server's `regexp` refuses it (a missing or
 * nested repetition, an inverted range, an unbalanced group). `\d` and `\w` are ASCII. `{n,m}` is
 * unrolled (m ≤ 16 by R5), so the longest valid pattern's program stays under 10 000
 * instructions. Pure; a program keeps its match buffers, so a match allocates nothing.
 *
 * `capture` (#888) finds a match anywhere in a subject and returns its first group, by the same
 * instructions and two save slots per thread: linear too, leftmost, a quantifier as greedy or as
 * lazy as it is written.
 */

const OP_CHAR = 0;
const OP_CLASS = 1;
const OP_ANY = 2;
const OP_SPLIT = 3;
const OP_JMP = 4;
const OP_START = 5;
const OP_END = 6;
const OP_MATCH = 7;
/** The start (a = 0) or end (a = 1) of the first group; only in a program compiled for `capture`. */
const OP_SAVE = 8;

/** A compiled pattern: its instructions and the Pike VM's reusable thread sets. */
export interface Program {
  /** The number of instructions. */
  readonly size: number;
  readonly op: Uint8Array;
  readonly a: Int32Array;
  readonly b: Int32Array;
  /** Each class's sorted, merged, inclusive [lo, hi] code point pairs (negation applied). */
  readonly classes: readonly Int32Array[];
  /** Two thread sets (dense lists and their sparse index) and the add stack. */
  readonly dense: readonly [Int32Array, Int32Array];
  readonly sparse: readonly [Int32Array, Int32Array];
  readonly stack: Int32Array;
}

type Node =
  | { readonly t: 'char'; readonly c: number }
  | { readonly t: 'class'; readonly ranges: readonly number[]; readonly negated: boolean }
  | { readonly t: 'any' }
  | { readonly t: 'start' }
  | { readonly t: 'end' }
  | { readonly t: 'empty' }
  | { readonly t: 'cat'; readonly items: readonly Node[] }
  | { readonly t: 'alt'; readonly items: readonly Node[] }
  | { readonly t: 'group'; readonly sub: Node }
  | {
      readonly t: 'rep';
      readonly sub: Node;
      readonly min: number;
      readonly max: number;
      readonly lazy: boolean;
    };

const DIGIT: readonly number[] = [0x30, 0x39];
const WORD: readonly number[] = [0x30, 0x39, 0x41, 0x5a, 0x5f, 0x5f, 0x61, 0x7a];
const MAX_CODE_POINT = 0x10ffff;
/** The largest repeat bound (R5). */
const MAX_REPEAT = 16;

/** Sorted, merged pairs. */
function merged(pairs: readonly number[]): number[] {
  const list: [number, number][] = [];
  for (let i = 0; i + 1 < pairs.length; i += 2) list.push([pairs[i] ?? 0, pairs[i + 1] ?? 0]);
  list.sort((x, y) => x[0] - y[0]);
  const out: number[] = [];
  for (const [lo, hi] of list) {
    const last = out.length - 1;
    if (last > 0 && lo <= (out[last] ?? 0) + 1) out[last] = Math.max(out[last] ?? 0, hi);
    else out.push(lo, hi);
  }
  return out;
}

/** The complement of sorted, merged pairs over every code point. */
function complement(r: readonly number[]): number[] {
  const out: number[] = [];
  let next = 0;
  for (let i = 0; i + 1 < r.length; i += 2) {
    const lo = r[i] ?? 0;
    if (lo > next) out.push(next, lo - 1);
    next = (r[i + 1] ?? 0) + 1;
  }
  if (next <= MAX_CODE_POINT) out.push(next, MAX_CODE_POINT);
  return out;
}

/** Thrown by the parser on syntax outside the subset; `compileRegex` returns null. */
class SyntaxFault extends Error {}

const isDigit = (c: number | undefined): boolean => c !== undefined && c >= 0x30 && c <= 0x39;
const isAlnum = (c: number): boolean =>
  isDigit(c) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

/** The character of an escape: `\t \f \v`, else the escaped punctuation itself. */
function escapedChar(e: number | undefined): number {
  if (e === undefined) throw new SyntaxFault('trailing backslash');
  if (e === 0x74) return 0x09;
  if (e === 0x66) return 0x0c;
  if (e === 0x76) return 0x0b;
  if (isAlnum(e)) throw new SyntaxFault('escape');
  return e;
}

/** A recursive descent parser over the pattern's code points. */
class Parser {
  private i = 0;
  /** Capturing groups opened so far. */
  groups = 0;
  private readonly s: readonly number[];

  constructor(s: readonly number[]) {
    this.s = s;
  }

  parse(): Node {
    const n = this.alt();
    if (this.i !== this.s.length) throw new SyntaxFault('unexpected )');
    return n;
  }

  private at(k = 0): number | undefined {
    return this.s[this.i + k];
  }

  private alt(): Node {
    const items = [this.cat()];
    while (this.at() === 0x7c) {
      this.i += 1;
      items.push(this.cat());
    }
    return items.length === 1 ? (items[0] as Node) : { t: 'alt', items };
  }

  private cat(): Node {
    const items: Node[] = [];
    for (;;) {
      const c = this.at();
      if (c === undefined || c === 0x7c || c === 0x29) break;
      let atom = this.atom();
      const q = this.quantifier();
      if (q !== null) {
        const lazy = this.at() === 0x3f;
        if (lazy) this.i += 1;
        atom = { t: 'rep', sub: atom, min: q[0], max: q[1], lazy };
        // A repetition of a repetition (`a**`, `a{2}{3}`) is refused, as the server's parser does.
        if (this.repeatStart()) throw new SyntaxFault('nested repetition');
      }
      items.push(atom);
    }
    if (items.length === 0) return { t: 'empty' };
    return items.length === 1 ? (items[0] as Node) : { t: 'cat', items };
  }

  private repeatStart(): boolean {
    const c = this.at();
    return c === 0x2a || c === 0x2b || c === 0x3f || (c === 0x7b && this.bounds() !== null);
  }

  /** `{n}`, `{n,}` or `{n,m}` at the cursor (no leading zero): [min, max (-1: none), length]. */
  private bounds(): [number, number, number] | null {
    let j = this.i + 1;
    const num = (): number | null => {
      const from = j;
      while (isDigit(this.s[j])) j += 1;
      const len = j - from;
      if (len === 0 || len > 3 || (len > 1 && this.s[from] === 0x30)) return null;
      let v = 0;
      for (let k = from; k < j; k++) v = v * 10 + ((this.s[k] ?? 0x30) - 0x30);
      return v;
    };
    const n = num();
    if (n === null) return null;
    let m = n;
    if (this.s[j] === 0x2c) {
      j += 1;
      if (this.s[j] === 0x7d) m = -1;
      else {
        const x = num();
        if (x === null) return null;
        m = x;
      }
    }
    if (this.s[j] !== 0x7d) return null;
    return [n, m, j + 1 - this.i];
  }

  private quantifier(): [number, number] | null {
    switch (this.at()) {
      case 0x2a:
        this.i += 1;
        return [0, -1];
      case 0x2b:
        this.i += 1;
        return [1, -1];
      case 0x3f:
        this.i += 1;
        return [0, 1];
      case 0x7b: {
        const r = this.bounds();
        if (r === null) throw new SyntaxFault('repeat');
        const [n, m, len] = r;
        if (n > MAX_REPEAT || m > MAX_REPEAT || (m !== -1 && m < n)) {
          throw new SyntaxFault('repeat bound');
        }
        this.i += len;
        return [n, m];
      }
      default:
        return null;
    }
  }

  private atom(): Node {
    const c = this.at();
    switch (c) {
      case undefined:
      case 0x2a:
      case 0x2b:
      case 0x3f:
      case 0x7b:
      case 0x7d:
      case 0x5d:
        throw new SyntaxFault('missing argument');
      case 0x2e:
        this.i += 1;
        return { t: 'any' };
      case 0x5e:
        this.i += 1;
        return { t: 'start' };
      case 0x24:
        this.i += 1;
        return { t: 'end' };
      case 0x28: {
        this.i += 1;
        let first = false;
        if (this.at() === 0x3f) {
          if (this.at(1) !== 0x3a) throw new SyntaxFault('group flag');
          this.i += 2;
        } else {
          first = this.groups === 0;
          this.groups += 1;
        }
        const inner = this.alt();
        if (this.at() !== 0x29) throw new SyntaxFault('missing )');
        this.i += 1;
        return first ? { t: 'group', sub: inner } : inner;
      }
      case 0x5b:
        return this.klass();
      case 0x5c: {
        const e = this.at(1);
        this.i += 2;
        if (e === 0x64 || e === 0x44) return { t: 'class', ranges: DIGIT, negated: e === 0x44 };
        if (e === 0x77 || e === 0x57) return { t: 'class', ranges: WORD, negated: e === 0x57 };
        return { t: 'char', c: escapedChar(e) };
      }
      default:
        this.i += 1;
        return { t: 'char', c };
    }
  }

  /** A class as the server's parser reads one: `\d \w`, then single characters and ranges. */
  private klass(): Node {
    this.i += 1;
    let negated = false;
    if (this.at() === 0x5e) {
      negated = true;
      this.i += 1;
    }
    const pairs: number[] = [];
    let first = true;
    for (;;) {
      const c = this.at();
      if (c === undefined) throw new SyntaxFault('missing ]');
      if (c === 0x5d && !first) {
        this.i += 1;
        break;
      }
      first = false;
      const e = c === 0x5c ? this.at(1) : undefined;
      if (e === 0x64 || e === 0x77) {
        pairs.push(...(e === 0x64 ? DIGIT : WORD));
        this.i += 2;
        continue;
      }
      const lo = this.classChar();
      let hi = lo;
      if (this.at() === 0x2d && this.at(1) !== undefined && this.at(1) !== 0x5d) {
        this.i += 1;
        hi = this.classChar();
        if (hi < lo) throw new SyntaxFault('inverted range');
      }
      pairs.push(lo, hi);
    }
    return { t: 'class', ranges: merged(pairs), negated };
  }

  private classChar(): number {
    const c = this.at();
    if (c === undefined) throw new SyntaxFault('missing ]');
    if (c !== 0x5c) {
      this.i += 1;
      return c;
    }
    const e = this.at(1);
    this.i += 2;
    return escapedChar(e);
  }
}

/** The instructions under construction. */
class Emitter {
  readonly op: number[] = [];
  readonly a: number[] = [];
  readonly b: number[] = [];
  readonly classes: Int32Array[] = [];
  private readonly saves: boolean;

  constructor(saves: boolean) {
    this.saves = saves;
  }

  emit(op: number, a = 0, b = 0): number {
    this.op.push(op);
    this.a.push(a);
    this.b.push(b);
    return this.op.length - 1;
  }

  get pc(): number {
    return this.op.length;
  }

  node(n: Node): void {
    switch (n.t) {
      case 'char':
        this.emit(OP_CHAR, n.c);
        return;
      case 'any':
        this.emit(OP_ANY);
        return;
      case 'start':
        this.emit(OP_START);
        return;
      case 'end':
        this.emit(OP_END);
        return;
      case 'empty':
        return;
      case 'group':
        if (this.saves) this.emit(OP_SAVE, 0);
        this.node(n.sub);
        if (this.saves) this.emit(OP_SAVE, 1);
        return;
      case 'class': {
        const ranges = merged(n.ranges);
        this.classes.push(Int32Array.from(n.negated ? complement(ranges) : ranges));
        this.emit(OP_CLASS, this.classes.length - 1);
        return;
      }
      case 'cat':
        for (const x of n.items) this.node(x);
        return;
      case 'alt': {
        // split L, next; L: x; jmp end; next: split … ; the last alternative needs no split.
        const jumps: number[] = [];
        n.items.forEach((x, k) => {
          if (k === n.items.length - 1) {
            this.node(x);
            return;
          }
          const split = this.emit(OP_SPLIT);
          this.a[split] = this.pc;
          this.node(x);
          jumps.push(this.emit(OP_JMP));
          this.b[split] = this.pc;
        });
        for (const j of jumps) this.a[j] = this.pc;
        return;
      }
      case 'rep': {
        for (let k = 0; k < n.min; k++) this.node(n.sub);
        // A split tries `a` first: the body, or the way out of a lazy repetition.
        const [body, out] = n.lazy ? [this.b, this.a] : [this.a, this.b];
        if (n.max === -1) {
          const loop = this.emit(OP_SPLIT);
          body[loop] = this.pc;
          this.node(n.sub);
          this.emit(OP_JMP, loop);
          out[loop] = this.pc;
          return;
        }
        const exits: number[] = [];
        for (let k = n.min; k < n.max; k++) {
          const split = this.emit(OP_SPLIT);
          body[split] = this.pc;
          exits.push(split);
          this.node(n.sub);
        }
        for (const e of exits) out[e] = this.pc;
      }
    }
  }
}

/**
 * The program of `p`, a pattern of the portable subset (see the module comment), or null for any
 * other syntax. A caller refuses what R1 to R6 refuse first (`portableRegexIssue`).
 */
export function compileRegex(p: string): Program | null {
  return compile(p, false)?.program ?? null;
}

/** `p` for `capture`, and how many capturing groups it has; null as `compileRegex`. */
export function compileCapture(p: string): { program: Program; groups: number } | null {
  return compile(p, true);
}

function compile(p: string, saves: boolean): { program: Program; groups: number } | null {
  const cps: number[] = [];
  for (const ch of p) cps.push(ch.codePointAt(0) ?? 0);
  const parser = new Parser(cps);
  let tree: Node;
  try {
    tree = parser.parse();
  } catch (e) {
    if (e instanceof SyntaxFault) return null;
    throw e;
  }
  const em = new Emitter(saves);
  em.node(tree);
  em.emit(OP_MATCH);
  const size = em.op.length;
  const program: Program = {
    size,
    op: Uint8Array.from(em.op),
    a: Int32Array.from(em.a),
    b: Int32Array.from(em.b),
    classes: em.classes,
    dense: [new Int32Array(size), new Int32Array(size)],
    sparse: [new Int32Array(size), new Int32Array(size)],
    stack: new Int32Array(2 * size + 2),
  };
  return { program, groups: parser.groups };
}

/** Whether code point `c` lies in the sorted pairs `r`. */
function inRanges(r: Int32Array, c: number): boolean {
  let lo = 0;
  let hi = (r.length >> 1) - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (c < (r[2 * mid] ?? 0)) hi = mid - 1;
    else if (c > (r[2 * mid + 1] ?? 0)) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * Adds the thread at `pc0` to set `set` (of `count` threads) at position `at` of a subject of
 * `end` units, following splits, jumps and the assertions that hold there; each instruction once.
 * Returns the set's new count.
 */
function addThread(
  prog: Program,
  set: 0 | 1,
  count: number,
  pc0: number,
  at: number,
  end: number,
): number {
  const { op, a, b, stack } = prog;
  const dense = prog.dense[set];
  const sparse = prog.sparse[set];
  let n = count;
  let sp = 0;
  stack[sp++] = pc0;
  while (sp > 0) {
    const pc = stack[--sp] ?? 0;
    const k = sparse[pc] ?? 0;
    if (k < n && dense[k] === pc) continue;
    sparse[pc] = n;
    dense[n] = pc;
    n += 1;
    switch (op[pc]) {
      case OP_SPLIT:
        stack[sp++] = b[pc] ?? 0;
        stack[sp++] = a[pc] ?? 0;
        break;
      case OP_JMP:
        stack[sp++] = a[pc] ?? 0;
        break;
      case OP_START:
        if (at === 0) stack[sp++] = pc + 1;
        break;
      case OP_END:
        if (at === end) stack[sp++] = pc + 1;
        break;
      default:
        break;
    }
  }
  return n;
}

/**
 * Whether the whole of `s` matches `prog` (as `^(?:p)$`): a Pike VM over the code points of `s`,
 * each instruction at most once per position.
 */
export function fullMatch(prog: Program, s: string): boolean {
  const { op, a, classes } = prog;
  const end = s.length;
  let cur: 0 | 1 = 0;
  let count = addThread(prog, 0, 0, 0, 0, end);
  let i = 0;
  while (i < end) {
    if (count === 0) return false;
    const c = s.codePointAt(i) ?? 0;
    const at = i + (c > 0xffff ? 2 : 1);
    const next: 0 | 1 = cur === 0 ? 1 : 0;
    const dense = prog.dense[cur];
    let nextCount = 0;
    for (let k = 0; k < count; k++) {
      const pc = dense[k] ?? 0;
      const o = op[pc];
      const ok =
        o === OP_ANY ||
        (o === OP_CHAR && a[pc] === c) ||
        (o === OP_CLASS && inRanges(classes[a[pc] ?? 0] ?? new Int32Array(0), c));
      if (ok) nextCount = addThread(prog, next, nextCount, pc + 1, at, end);
    }
    cur = next;
    count = nextCount;
    i = at;
  }
  const dense = prog.dense[cur];
  for (let k = 0; k < count; k++) if (op[dense[k] ?? 0] === OP_MATCH) return true;
  return false;
}

/** A thread of `capture`: its instruction and its two save slots (-1: not set). */
interface Thread {
  readonly pc: number;
  readonly from: number;
  readonly to: number;
}

/** Follows splits, jumps, saves and assertions from `t`, best first; each instruction once a position. */
function follow(
  prog: Program,
  into: Thread[],
  seen: Uint8Array,
  t: Thread,
  at: number,
  end: number,
): void {
  const stack: Thread[] = [t];
  for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
    const { pc, from, to } = x;
    if (seen[pc] === 1) continue;
    seen[pc] = 1;
    const go = (next: number): void => {
      stack.push({ pc: next, from, to });
    };
    switch (prog.op[pc]) {
      case OP_SPLIT:
        go(prog.b[pc] ?? 0);
        go(prog.a[pc] ?? 0);
        break;
      case OP_JMP:
        go(prog.a[pc] ?? 0);
        break;
      case OP_START:
        if (at === 0) go(pc + 1);
        break;
      case OP_END:
        if (at === end) go(pc + 1);
        break;
      case OP_SAVE:
        stack.push(prog.a[pc] === 0 ? { pc: pc + 1, from: at, to } : { pc: pc + 1, from, to: at });
        break;
      default:
        into.push(x);
    }
  }
}

/**
 * The first group of the leftmost match of `prog` (`compileCapture`) in `s`: null without a match, '' for a
 * group that took no part in it.
 */
export function capture(prog: Program, s: string): string | null {
  const end = s.length;
  let cur: Thread[] = [];
  let best: Thread | null = null;
  for (let i = 0; ;) {
    const seen = new Uint8Array(prog.size);
    const here: Thread[] = [];
    for (const t of cur) follow(prog, here, seen, t, i, end);
    // A match can begin here only while none has: the leftmost wins.
    if (best === null) follow(prog, here, seen, { pc: 0, from: -1, to: -1 }, i, end);
    const c = i < end ? (s.codePointAt(i) ?? 0) : -1;
    const next: Thread[] = [];
    for (const t of here) {
      const o = prog.op[t.pc];
      if (o === OP_MATCH) {
        // Threads after this one are worse, and those before it may still find a better match.
        best = t;
        break;
      }
      const a = prog.a[t.pc] ?? 0;
      const ok =
        c >= 0 &&
        (o === OP_ANY ||
          (o === OP_CHAR && a === c) ||
          (o === OP_CLASS && inRanges(prog.classes[a] ?? new Int32Array(0), c)));
      if (ok) next.push({ ...t, pc: t.pc + 1 });
    }
    if (i >= end || (best !== null && next.length === 0)) break;
    cur = next;
    i += c > 0xffff ? 2 : 1;
  }
  if (best === null) return null;
  return best.from < 0 || best.to < best.from ? '' : s.slice(best.from, best.to);
}
