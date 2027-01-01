/**
 * A person's pattern, matched here and never by the browser's own engine: that one tries every way, and for `(a+)+$` these
 * double with each letter. This one goes through a text once with all ways at a time (a Pike machine), so a text costs at the
 * most its letters times the pattern's states. What a pattern means is as in RE2, which the sources have: the leftmost place,
 * and there the way that the pattern names first. What isn't known here is refused, never guessed.
 * The stored patterns of boards are matched here too, by way of `vis/regexVm.ts`, which has their rules.
 */

const MOST_STATES = 1_000;
const MOST_LETTERS = 2_000;
const MOST_DEEP = 100;
const MOST_COUNT = 1_000;
const MOST_COUNT_PORTABLE = 16;
/** The last letter that there is. */
const LAST = 0x10ffff;

/** `wrong`: no pattern for the sources either. `unknown`: perhaps one, but none that is read here, or too large. */
export type Refusal = 'wrong' | 'unknown';

class Refused extends Error {
  // Written out, as the scripts run this file with its types left out only.
  readonly why: Refusal;
  constructor(why: Refusal) {
    super(why);
    this.why = why;
  }
}
const no = (why: Refusal): never => {
  throw new Refused(why);
};

export interface How {
  readonly anyCase?: boolean;
  /** `.` takes the end of a line too. */
  readonly dotAll?: boolean;
  /** What may stand before and after what is looked for, as in `.*timeout.*`, isn't a part of it. */
  readonly isCore?: boolean;
  /** `.` and `\s` take the letters that they do in the browser, and `\u00e9` is one. */
  readonly isBrowser?: boolean;
  /** Groups only hold together: nobody asks what is in them. */
  readonly isGroupless?: boolean;
  /** Only what the server and the engine read alike (T28-002, R3 and R5): what the stored patterns of boards may have. */
  readonly isPortable?: boolean;
  /** States once counted repeats are written out, 1,000 if nothing is said. */
  readonly mostStates?: number;
}

/** How much work may be done yet, in steps of one state; below 0 it was too much, and the answer counts for nothing. */
export interface Budget {
  left: number;
}

// --- letters ---

/** Pairs of letters, each from and to. */
const SETS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    d: '09',
    w: '09AZ__az',
    s: '\t\n\f\r  ',
    alnum: '09AZaz',
    alpha: 'AZaz',
    ascii: '\0\x7f',
    blank: '\t\t  ',
    cntrl: '\0\x1f\x7f\x7f',
    digit: '09',
    graph: '!~',
    lower: 'az',
    print: ' ~',
    punct: '!/:@[`{~',
    space: '\t\r  ',
    upper: 'AZ',
    word: '09AZ__az',
    xdigit: '09AFaf',
  }),
);
const BROWSER_SPACE =
  '\t\r  \xa0\xa0\u1680\u1680\u2000\u200a\u2028\u2029\u202f\u202f\u205f\u205f\u3000\u3000\ufeff\ufeff';
const LINE_ENDS = '\n\n\r\r\u2028\u2029';

interface Ranges {
  readonly not: boolean;
  /** Each from and to. */
  readonly of: readonly number[];
}
const rangesOf = (pairs: string, not = false): Ranges => ({
  not,
  of: Array.from(pairs, (x) => x.codePointAt(0) ?? 0),
});

const cased = (c: number, to: 'toLowerCase' | 'toUpperCase'): number => {
  const x = String.fromCodePoint(c)[to]();
  const other = x.codePointAt(0) ?? c;
  // One that becomes two has no other case, nor has the i without a dot.
  return x.length > (other > 0xffff ? 2 : 1) || c === 0x131 ? c : other;
};
/** One letter for all of its cases. */
export const plain = (c: number): number => cased(cased(c, 'toUpperCase'), 'toLowerCase');

/** Pairs in their order, each from and to, those that touch as one. */
function sorted(pairs: readonly number[]): number[] {
  const each = Array.from({ length: pairs.length / 2 }, (_, i) => [
    pairs[2 * i] ?? 0,
    pairs[2 * i + 1] ?? 0,
  ]).sort(([a = 0], [b = 0]) => a - b);
  const out: number[] = [];
  for (const [from = 0, to = 0] of each) {
    const end = out.at(-1);
    if (end !== undefined && from <= end + 1) out[out.length - 1] = Math.max(end, to);
    else out.push(from, to);
  }
  return out;
}
/** Pairs of common letters with all of their cases, two of which are beyond those. */
function inAllCases(pairs: readonly number[]): number[] {
  const out = [...pairs];
  for (let i = 0; i < pairs.length; i += 2)
    for (let c = pairs[i] ?? 0; c <= (pairs[i + 1] ?? 0); c++) {
      const low = plain(c);
      for (const x of [low, cased(low, 'toUpperCase'), { 107: 0x212a, 115: 0x17f }[low] ?? c])
        out.push(x, x);
    }
  return out;
}
/** The letters with a third case, as the sign of a micrometre has: it is neither the small nor the large one of its letter. */
let third: readonly number[] | null = null;
const thirds = (): readonly number[] =>
  (third ??= Array.from({ length: 0x2200 }, (_, c) => c).filter(
    (c) => c > 127 && plain(c) !== c && cased(plain(c), 'toUpperCase') !== c,
  ));
/** Pairs with the letters whose third case is in them. */
const withThirds = (pairs: readonly number[]): readonly number[] => {
  const isIn = (c: number) =>
    pairs.some((from, i) => i % 2 === 0 && from <= c && c <= (pairs[i + 1] ?? 0));
  const more = pairs.some((c) => c > 127) ? thirds().filter(isIn) : [];
  return [...pairs, ...more.flatMap((c) => [plain(c), plain(c)])];
};
/** All letters but those of pairs in their order. */
function others(pairs: readonly number[]): number[] {
  const out: number[] = [];
  let from = 0;
  for (let i = 0; i < pairs.length; i += 2) {
    if ((pairs[i] ?? 0) > from) out.push(from, (pairs[i] ?? 0) - 1);
    from = (pairs[i + 1] ?? 0) + 1;
  }
  return from > LAST ? out : [...out, from, LAST];
}

/** The letters that a state takes: a table for the common ones, and looked up by halving for the others. */
class Letters {
  readonly common: Uint8Array;
  /** What looking one up costs, in steps. */
  readonly #cost: number;
  readonly #of: readonly number[];
  readonly #not: boolean;
  readonly #anyCase: boolean;
  /** The last one that was looked up: a repeat has the same letters in each of its states. */
  #last = -1;
  #was = false;

  constructor(all: readonly Ranges[], not: boolean, anyCase: boolean) {
    this.#of = sorted(
      all.flatMap((r) => {
        if (!anyCase) return r.not ? others(sorted(r.of)) : r.of;
        return r.not ? others(sorted(inAllCases(r.of))) : withThirds(r.of);
      }),
    );
    this.#not = not;
    this.#anyCase = anyCase;
    this.#cost = Math.ceil(Math.log2(this.#of.length + 1));
    this.common = Uint8Array.from({ length: 128 }, (_, c) => {
      const low = c >= 65 && c <= 90 ? c + 32 : c;
      return Number(this.#look(c, low, low >= 97 && low <= 122 ? low - 32 : low));
    });
  }

  /** Whether it takes a letter, which has these cases. */
  takes(c: number, low: number, up: number, budget: Budget): boolean {
    if (c !== this.#last) {
      budget.left -= this.#cost;
      this.#last = c;
      this.#was = this.#look(c, low, up);
    }
    return this.#was;
  }

  #look(c: number, low: number, up: number): boolean {
    const isIn =
      this.#isIn(c) ||
      (this.#anyCase && ((low !== c && this.#isIn(low)) || (up !== c && this.#isIn(up))));
    return isIn !== this.#not;
  }

  #isIn(c: number): boolean {
    const of = this.#of;
    let from = 0;
    let to = of.length / 2;
    while (from < to) {
      const k = (from + to) >> 1;
      if (c < (of[2 * k] ?? 0)) to = k;
      else if (c > (of[2 * k + 1] ?? 0)) from = k + 1;
      else return true;
    }
    return false;
  }
}

// --- the program ---

type Check = (text: string, at: number) => boolean;
const isWord = (text: string, at: number) => {
  const c = text.charCodeAt(at);
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95;
};
const atBegin: Check = (_, at) => at === 0;
const atEnd: Check = (text, at) => at === text.length;
const atLineBegin: Check = (text, at) => at === 0 || text[at - 1] === '\n';
const atLineEnd: Check = (text, at) => at === text.length || text[at] === '\n';
const atEdge: Check = (text, at) => isWord(text, at - 1) !== isWord(text, at);

/** One state: letters that it takes, a check of the place, the mark of a group, two ways (the first is tried first), the end. */
interface State {
  readonly letters: Letters | null;
  readonly check: Check | null;
  /** The begin of group n is 2n, its end 2n + 1; -1: none. */
  readonly mark: number;
  to: number;
  or: number;
}
const state = (s: Partial<State>): State => ({
  letters: null,
  check: null,
  mark: -1,
  to: -1,
  or: -1,
  ...s,
});

/** A piece of the pattern: how many states it is, which is known before one of them is written. */
interface Piece {
  readonly size: number;
  readonly write: (out: State[]) => void;
  /** `.`, or any number of them. */
  readonly any?: 'one' | 'all';
}
/** Set for the pattern that is read. */
let mostStates = MOST_STATES;
const piece = (size: number, write: Piece['write'], any?: Piece['any']): Piece =>
  size > mostStates ? no('unknown') : { size, write, ...(any && { any }) };
const one = (s: Partial<State>, any?: Piece['any']): Piece =>
  piece(
    1,
    (out) => {
      out.push(state({ to: out.length + 1, ...s }));
    },
    any,
  );
const sizeOf = (all: readonly Piece[]) => all.reduce((n, p) => n + p.size, 0);

const row = (all: readonly Piece[]): Piece =>
  all.length === 0
    ? one({})
    : piece(sizeOf(all), (out) => {
        for (const p of all) p.write(out);
      });

function either(all: readonly Piece[]): Piece {
  const [only] = all;
  if (only !== undefined && all.length === 1) return only;
  return piece(sizeOf(all) + 2 * (all.length - 1), (out) => {
    const ends: State[] = [];
    all.forEach((p, i) => {
      if (i === all.length - 1) {
        p.write(out);
        return;
      }
      const fork = state({ to: out.length + 1 });
      out.push(fork);
      p.write(out);
      const end = state({});
      ends.push(end);
      out.push(end);
      fork.or = out.length;
    });
    for (const e of ends) e.to = out.length;
  });
}

/** Written out: `a{2,4}` is `aa(a(a)?)?`, `a{2,}` is `aa+`, and `a*` is `(a+)?`, which is right for an `a` that may be empty too. */
function repeated(p: Piece, min: number, max: number, isLazy: boolean): Piece {
  const isOpen = max === Infinity;
  const extra = isOpen ? (min === 0 ? 2 : 1) : max - min;
  const copies = isOpen ? Math.max(1, min) : max;
  if (copies === 0) return one({});
  const fork = (here: number, on: number) => (isLazy ? { to: on, or: here } : { to: here, or: on });
  return piece(
    p.size * copies + extra,
    (out) => {
      const skips: State[] = [];
      let begin = 0;
      for (let i = 0; i < copies; i++) {
        if (i >= min) {
          const skip = state({});
          skips.push(skip);
          out.push(skip);
          Object.assign(skip, fork(out.length, -1));
        }
        begin = out.length;
        p.write(out);
      }
      if (isOpen) out.push(state(fork(begin, out.length + 1)));
      for (const s of skips) s[isLazy ? 'to' : 'or'] = out.length;
    },
    isOpen && min === 0 && p.any === 'one' ? 'all' : undefined,
  );
}

// --- reading a pattern ---

const COUNT = /\{(0|[1-9]\d*)(?:(,)(0|[1-9]\d*)?)?\}/y;
const FLAGS = /\(\?([imsU]*)(-[imsU]+)?([:)])/y;
const NAME = /\(\?P?<(\w+)>/y;
const HEX = /\\x(?:([\da-f]{2})|\{([\da-f]+)\})/iy;
/** As the browser writes a letter: by one number or two halves, or by all of it. */
const UNITS = /\\u(?:d[89ab][\da-f]{2}\\u(d[c-f][\da-f]{2})|[\da-f]{4}|\{([\da-f]+)\})/iy;
const hexOf = (digits: string): number => {
  const c = parseInt(digits, 16);
  return c > LAST ? no('wrong') : c;
};
const POSIX = /\[:\^?(\w{2,}):\]/y;
const CONTROLS: Readonly<Record<string, number>> = { a: 7, t: 9, n: 10, v: 11, f: 12, r: 13 };

interface Read {
  readonly piece: Piece;
  /** The names of the groups by their number; '' has none. The first is the whole. */
  readonly names: readonly string[];
  /** Some letters are taken in any case. */
  readonly anyCase: boolean;
}

function read(source: string, how: How): Read {
  mostStates = how.mostStates ?? MOST_STATES;
  const isPortable = how.isPortable === true;
  let at = 0;
  let deep = 0;
  let flags = { i: how.anyCase === true, s: how.dotAll === true, m: false };
  const names = [''];
  let anyCase = false;

  const take = (r: RegExp): RegExpExecArray | null => {
    r.lastIndex = at;
    const m = r.exec(source);
    if (m !== null) at = r.lastIndex;
    return m;
  };
  const letter = (): number => {
    const c = source.codePointAt(at) ?? no('wrong');
    at += c > 0xffff ? 2 : 1;
    return c;
  };
  const taking = (all: readonly Ranges[], not = false, any?: Piece['any']) => {
    anyCase ||= flags.i;
    return one({ letters: new Letters(all, not, flags.i) }, any);
  };
  const single = (c: number): Ranges => {
    const p = flags.i ? plain(c) : c;
    return { not: false, of: [c, c, p, p] };
  };

  /** What stands behind a `\`: a letter, or a kind of letters. */
  const escaped = (isInClass = false): number | Ranges => {
    if (
      isPortable &&
      !(isInClass ? /^\\[dwtfv\W_]/ : /^\\[dwDWtfv\W_]/).test(source.slice(at, at + 2))
    )
      no('wrong');
    const hex = take(HEX);
    if (hex !== null) {
      return hexOf(hex[1] ?? hex[2] ?? '');
    }
    const own = how.isBrowser === true ? take(UNITS) : null;
    if (own !== null) {
      const [all, half, whole = all.slice(2)] = own;
      if (half === undefined) return hexOf(whole);
      return 0x10000 + ((hexOf(all.slice(2, 6)) & 0x3ff) << 10) + (hexOf(half) & 0x3ff);
    }
    at++;
    const x = source.charAt(at);
    if (/[dws]/i.test(x)) {
      at++;
      const low = x.toLowerCase();
      const pairs = low === 's' && how.isBrowser === true ? BROWSER_SPACE : SETS.get(low);
      return rangesOf(pairs ?? '', x !== low);
    }
    // Classes of Unicode, quoted texts, numbers of letters.
    if (/[pPQEC0]/.test(x) || /^[1-7][0-7]/.test(source.slice(at, at + 2))) no('unknown');
    const c = letter();
    return CONTROLS[x] ?? (/[^\w\u0080-\uffff]|_/.test(x) ? c : no('wrong'));
  };

  const klass = (): Piece => {
    at++;
    const not = source[at] === '^';
    if (not) at++;
    // An empty one for the browser.
    if (how.isBrowser === true && source[at] === ']') no('unknown');
    const all: Ranges[] = [];
    const next = () => (source[at] === '\\' ? escaped(true) : letter());
    for (let isFirst = true; isFirst || source[at] !== ']'; isFirst = false) {
      const named = take(POSIX);
      if (named !== null) {
        if (isPortable) no('wrong');
        all.push(rangesOf(SETS.get(named[1] ?? '') ?? no('wrong'), named[0][2] === '^'));
        continue;
      }
      const from = next();
      if (typeof from !== 'number') all.push(from);
      else if (source[at] !== '-' || source[at + 1] === ']') all.push(single(from));
      else {
        at++;
        const to = next();
        if (typeof to !== 'number' || to < from) return no('wrong');
        all.push({ not: false, of: [from, to] });
      }
    }
    at++;
    return taking(all, not);
  };

  const inside = (): Piece => {
    if (++deep > MOST_DEEP) no('unknown');
    const p = alternatives(false);
    deep--;
    if (source[at++] !== ')') no('wrong');
    return p;
  };

  /** Null: it was only flags for what follows. */
  const group = (): Piece | null => {
    const set = take(FLAGS);
    if (set !== null) {
      const [all, on = '', off = '', end] = set;
      if (isPortable && all !== '(?:') no('wrong');
      if ((on + off).includes('U')) no('unknown');
      const before = flags;
      const flag = (x: 'i' | 's' | 'm') => !off.includes(x) && (on.includes(x) || before[x]);
      flags = { i: flag('i'), s: flag('s'), m: flag('m') };
      if (end === ')') return null;
      const p = inside();
      flags = before;
      return p;
    }
    const name = take(NAME)?.[1] ?? '';
    if (isPortable && name !== '') no('wrong');
    if (name === '') at++;
    if (name === '' && source[at] === '?') no('wrong');
    // Some sources take a name twice.
    if (name !== '' && names.includes(name)) no('unknown');
    const mark = 2 * names.length;
    names.push(name);
    const p = inside();
    return how.isGroupless === true ? p : row([one({ mark }), p, one({ mark: mark + 1 })]);
  };

  const atom = (): Piece | null => {
    const two = source.slice(at, at + 2);
    const check = { '\\b': atEdge, '\\A': atBegin, '\\z': atEnd }[two];
    if (check !== undefined || two === '\\B') {
      if (isPortable) no('wrong');
      at += 2;
      return one({ check: check ?? ((text, i) => !atEdge(text, i)) });
    }
    switch (two[0]) {
      case '(':
        return group();
      case '[':
        return klass();
      case '\\': {
        const x = escaped();
        return taking([typeof x === 'number' ? single(x) : x]);
      }
      case '.':
        at++;
        return taking(
          flags.s ? [] : [rangesOf(how.isBrowser === true ? LINE_ENDS : '\n\n')],
          true,
          'one',
        );
      case '^':
        at++;
        return one({ check: flags.m ? atLineBegin : atBegin });
      case '$':
        at++;
        return one({ check: flags.m ? atLineEnd : atEnd });
      case '*':
      case '+':
      case '?':
        return no('wrong');
      default:
        if (isPortable && /[{}\]]/.test(two[0] ?? '')) no('wrong');
        return take(COUNT) === null ? taking([single(letter())]) : no('wrong');
    }
  };

  const repeat = (): readonly [number, number] | null => {
    const counted = take(COUNT);
    if (counted !== null) {
      const min = Number(counted[1]);
      const max = counted[2] === undefined ? min : Number(counted[3] ?? Infinity);
      const most = isPortable ? MOST_COUNT_PORTABLE : MOST_COUNT;
      const isRight = min <= most && min <= max && (max <= most || max === Infinity);
      return isRight ? [min, max] : no('wrong');
    }
    const x = source[at];
    if (x !== '*' && x !== '+' && x !== '?') return null;
    at++;
    return [x === '+' ? 1 : 0, x === '?' ? 1 : Infinity];
  };

  function alternatives(isTop: boolean): Piece {
    const before = flags;
    const all: Piece[] = [];
    let pieces: Piece[] = [];
    for (;;) {
      const x = source[at];
      if (x === undefined || x === ')' || x === '|') {
        if (isTop && how.isCore === true) {
          while (pieces[0]?.any === 'all') pieces.shift();
          while (pieces.at(-1)?.any === 'all') pieces.pop();
        }
        all.push(row(pieces));
        pieces = [];
        if (x !== '|') break;
        at++;
        continue;
      }
      const p = atom();
      if (p === null) {
        if (pieces.length > 0 && repeat() !== null) no('unknown');
        continue;
      }
      const times = repeat();
      if (times === null) {
        pieces.push(p);
        continue;
      }
      const isLazy = source[at] === '?';
      if (isLazy) at++;
      pieces.push(repeated(p, ...times, isLazy));
      if (repeat() !== null) no('wrong');
    }
    flags = before;
    return either(all);
  }

  if (source.length > MOST_LETTERS) no('unknown');
  const whole = alternatives(true);
  if (at < source.length) no('wrong');
  return { piece: row([whole]), names, anyCase };
}

// --- matching ---

/** What a way has gone through, the last mark first. */
interface Trail {
  readonly mark: number;
  readonly at: number;
  readonly before: Trail | null;
}

interface Found {
  readonly trail: Trail;
  readonly end: number;
}

/** The ways at one place, the one to prefer first. */
interface Ways {
  n: number;
  readonly states: Int32Array;
  readonly trails: (Trail | null)[];
}

/** What is looked for in a line. */
export interface Finder {
  /** The places that it has in the first letters of a text, without empty ones. */
  places(
    text: string,
    upTo: number,
    most: number,
    budget: Budget,
  ): readonly (readonly [number, number])[];
}

export class Matcher implements Finder {
  readonly #states: readonly State[];
  readonly #names: readonly string[];
  /** The common letters that a match may begin with. */
  readonly #first = new Uint8Array(128);
  #mayBeEmpty = false;
  /** When each state was last come to, so that it is gone into once at a place. */
  readonly #seen: Int32Array;
  #turn = 0;
  readonly #mostTurns: number;
  readonly #anyCase: boolean;
  #now: Ways;
  #next: Ways;
  /** Those to go on from later, at one place. */
  readonly #later: Ways;

  /** `mostTurns`: places before what was seen is begun anew, as many as its numbers can hold. */
  constructor(source: string, how: How, mostTurns = 2 ** 31 - 1) {
    const { piece: all, names, anyCase } = read(source, how);
    this.#mostTurns = mostTurns;
    this.#anyCase = anyCase;
    const states: State[] = [];
    all.write(states);
    states.push(state({}));
    this.#states = states;
    this.#names = names;
    this.#seen = new Int32Array(states.length);
    const ways = () => ({ n: 0, states: new Int32Array(states.length), trails: [] });
    this.#now = ways();
    this.#next = ways();
    this.#later = ways();
    const reached = new Set([0]);
    for (const k of reached) {
      const s = states[k];
      s?.letters?.common.forEach((x, c) => (this.#first[c] ||= x));
      if (s?.letters !== null) continue;
      if (s.to < 0) this.#mayBeEmpty = true;
      for (const x of [s.to, s.or]) if (x >= 0) reached.add(x);
    }
  }

  get size(): number {
    return this.#states.length;
  }

  /** Whether it is anywhere in a text. */
  isIn(text: string, budget: Budget): boolean {
    return this.#run(text, 0, text.length, budget, 'any') !== null;
  }

  places(
    text: string,
    upTo: number,
    most: number,
    budget: Budget,
  ): readonly (readonly [number, number])[] {
    const out: (readonly [number, number])[] = [];
    const to = Math.min(upTo, text.length);
    let at = 0;
    while (at < to && out.length < most) {
      const found = this.#run(text, at, to, budget);
      // At the cut nobody knows how it goes on.
      if (found === null || (found.end >= to && to < text.length)) break;
      let first = found.trail;
      while (first.before !== null) first = first.before;
      if (found.end > first.at) out.push([first.at, found.end]);
      at = Math.max(found.end, first.at + ((text.codePointAt(first.at) ?? 0) > 0xffff ? 2 : 1));
    }
    return out;
  }

  get groups(): number {
    return this.#names.length - 1;
  }

  /** The groups of a text that it fits from begin to end, by number and by name; else null. */
  groupsOf(text: string, budget: Budget): ReadonlyMap<string, string> | null {
    return this.#groupsIn(text, this.#run(text, 0, text.length, budget, 'whole'));
  }

  /** What the first group has where it is found first; '' if it has no part in that; null: it isn't found. */
  firstGroup(text: string, budget: Budget): string | null {
    const groups = this.#groupsIn(text, this.#run(text, 0, text.length, budget));
    return groups === null ? null : (groups.get('1') ?? '');
  }

  #groupsIn(text: string, found: Found | null): ReadonlyMap<string, string> | null {
    if (found === null) return null;
    const marks = new Map([[1, found.end]]);
    for (let t: Trail | null = found.trail; t !== null; t = t.before)
      if (!marks.has(t.mark)) marks.set(t.mark, t.at);
    const out = new Map<string, string>();
    this.#names.forEach((name, k) => {
      const end = marks.get(2 * k + 1);
      if (end === undefined) return;
      const own = text.slice(marks.get(2 * k), end);
      out.set(String(k), own);
      if (name !== '') out.set(name, own);
    });
    return out;
  }

  /** Whether a text fits it from begin to end. */
  isAll(text: string, budget: Budget): boolean {
    return this.#run(text, 0, text.length, budget, 'whole') !== null;
  }

  /** At another place nothing is seen yet. */
  #goOn(): void {
    if (this.#turn >= this.#mostTurns) {
      this.#seen.fill(0);
      this.#turn = 0;
    }
    this.#turn++;
  }

  /** Goes on from a state to all that are reached without a letter, the better way first. */
  #add(ways: Ways, from: number, text: string, at: number, begin: Trail, budget: Budget): void {
    const { states, trails } = this.#later;
    const all = this.#states;
    const seen = this.#seen;
    const turn = this.#turn;
    let n = 0;
    let k = from;
    let trail = begin;
    let steps = 0;
    for (;;) {
      steps++;
      if (seen[k] !== turn) {
        seen[k] = turn;
        const s = all[k] as State;
        if (s.letters !== null || s.to < 0) {
          ways.states[ways.n] = k;
          ways.trails[ways.n++] = trail;
        } else if (s.check === null || s.check(text, at)) {
          if (s.or >= 0) {
            states[n] = s.or;
            trails[n++] = trail;
          }
          if (s.mark >= 0) trail = { mark: s.mark, at, before: trail };
          k = s.to;
          continue;
        }
      }
      if (n === 0) break;
      k = states[--n] as number;
      trail = trails[n] as Trail;
    }
    budget.left -= steps;
  }

  /** The first match from a place on, in the letters before another; `any`: or a worse one; `whole`: only one of all letters. */
  #run(
    text: string,
    from: number,
    to: number,
    budget: Budget,
    want?: 'any' | 'whole',
  ): Found | null {
    const isWhole = want === 'whole';
    const all = this.#states;
    let found: Found | null = null;
    this.#now.n = 0;
    this.#goOn();
    for (let at = from; ;) {
      const now = this.#now;
      const c = at < to ? (text.codePointAt(at) ?? -1) : -1;
      if (found === null && (!isWhole || at === 0)) {
        if (this.#mayBeEmpty || c > 127 || this.#first[c] === 1)
          this.#add(now, 0, text, at, { mark: 0, at, before: null }, budget);
        else budget.left--;
      } else if (now.n === 0) return found;
      if (budget.left < 0) return null;
      const next = this.#next;
      next.n = 0;
      this.#goOn();
      // The cases of a letter are worked out once for all states.
      let low = c;
      let up = c;
      if (c > 127 && this.#anyCase && now.n > 0) {
        low = plain(c);
        up = cased(low, 'toUpperCase');
        budget.left -= CASE_COST;
      }
      const then = at + (c > 0xffff ? 2 : 1);
      for (let i = 0; i < now.n; i++) {
        budget.left--;
        const s = all[now.states[i] as number] as State;
        const trail = now.trails[i] as Trail;
        if (s.letters === null) {
          if (isWhole && at < to) continue;
          found = { trail, end: at };
          if (want === 'any') return found;
          // The ways after this one are worse.
          break;
        }
        if (c < 0) {
          // A better way would go on behind the cut.
          if (to < text.length) return null;
        } else if (c < 128 ? s.letters.common[c] === 1 : s.letters.takes(c, low, up, budget))
          this.#add(next, s.to, text, then, trail, budget);
      }
      if (c < 0) return found;
      this.#now = next;
      this.#next = now;
      at = then;
    }
  }
}

/** Steps for the cases of one letter. */
const CASE_COST = 20;

/** Patterns are asked for again with each value and each line. */
const known = new Map<string, Matcher | Refusal>();
const MOST_KNOWN = 50;

export function compiled(source: string, how: How): Matcher | Refusal {
  try {
    return new Matcher(source, how);
  } catch (e) {
    if (e instanceof Refused) return e.why;
    throw e;
  }
}

export function matcherOf(source: string, how: How = {}): Matcher | Refusal {
  const key = `${JSON.stringify(how)}${source}`;
  let m = known.get(key);
  if (m === undefined) {
    m = compiled(source, how);
    if (known.size >= MOST_KNOWN) known.clear();
    known.set(key, m);
  }
  return m;
}
