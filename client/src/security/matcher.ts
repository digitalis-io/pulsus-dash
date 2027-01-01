/**
 * A person's pattern, matched here and never by the browser's own engine: that one tries every way, and for `(a+)+$` these
 * double with each letter. This one goes through a text once with all ways at a time (a Pike machine), so a text costs at the
 * most its letters times the pattern's states. What a pattern means is as in RE2, which the sources have: the leftmost place,
 * and there the way that the pattern names first. What isn't known here is refused, never guessed.
 * (The stored patterns of boards have a smaller one, `vis/regexVm.ts`, for the subset that the server and the engine share.)
 */

const MOST_STATES = 1_000;
const MOST_LETTERS = 2_000;
const MOST_DEEP = 100;
const MOST_COUNT = 1_000;

/** `wrong`: no pattern for the sources either. `unknown`: perhaps one, but none that is read here, or too large. */
export type Refusal = 'wrong' | 'unknown';

class Refused extends Error {
  constructor(readonly why: Refusal) {
    super(why);
  }
}
const no = (why: Refusal): never => {
  throw new Refused(why);
};

export interface How {
  /** It is a text: no letter of it stands for anything else. */
  readonly isText?: boolean;
  readonly anyCase?: boolean;
  /** `.` takes the end of a line too. */
  readonly dotAll?: boolean;
  /** What may stand before and after what is looked for, as in `.*timeout.*`, isn't a part of it. */
  readonly isCore?: boolean;
  /** `.` and `\s` take the letters that they do in the browser. */
  readonly isBrowser?: boolean;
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
const plain = (c: number): number => cased(cased(c, 'toUpperCase'), 'toLowerCase');

/** The letters that a state takes: a table for the common ones. */
interface Letters {
  readonly common: Uint8Array;
  readonly takes: (c: number) => boolean;
}

function lettersOf(all: readonly Ranges[], not: boolean, anyCase: boolean): Letters {
  const isIn = ({ of }: Ranges, c: number) => {
    for (let i = 0; i < of.length; i += 2)
      if (c >= (of[i] ?? 0) && c <= (of[i + 1] ?? 0)) return true;
    return false;
  };
  const takes = (c: number) => {
    const low = anyCase ? plain(c) : c;
    const up = anyCase ? cased(low, 'toUpperCase') : c;
    return (
      all.some((r) => (isIn(r, c) || (anyCase && (isIn(r, low) || isIn(r, up)))) !== r.not) !== not
    );
  };
  return { common: Uint8Array.from({ length: 128 }, (_, c) => Number(takes(c))), takes };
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
const piece = (size: number, write: Piece['write'], any?: Piece['any']): Piece =>
  size > MOST_STATES ? no('unknown') : { size, write, ...(any && { any }) };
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
const POSIX = /\[:\^?(\w{2,}):\]/y;
const CONTROLS: Readonly<Record<string, number>> = { a: 7, t: 9, n: 10, v: 11, f: 12, r: 13 };

function read(source: string, how: How): { readonly piece: Piece; readonly names: string[] } {
  let at = 0;
  let deep = 0;
  let flags = { i: how.anyCase === true, s: how.dotAll === true, m: false };
  /** By their number; '' has none. The first is the whole. */
  const names = [''];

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
  const taking = (all: readonly Ranges[], not = false, any?: Piece['any']) =>
    one({ letters: lettersOf(all, not, flags.i) }, any);
  const single = (c: number): Ranges => {
    const p = flags.i ? plain(c) : c;
    return { not: false, of: [c, c, p, p] };
  };

  /** What stands behind a `\`: a letter, or a kind of letters. */
  const escaped = (): number | Ranges => {
    const hex = take(HEX);
    if (hex !== null) {
      const c = parseInt(hex[1] ?? hex[2] ?? '', 16);
      return c > 0x10ffff ? no('wrong') : c;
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
    const next = () => (source[at] === '\\' ? escaped() : letter());
    for (let isFirst = true; isFirst || source[at] !== ']'; isFirst = false) {
      const named = take(POSIX);
      if (named !== null) {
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
      const [, on = '', off = '', end] = set;
      if (on + off === '' && end === ')') no('wrong');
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
    if (name === '') at++;
    if (name === '' && source[at] === '?') no('wrong');
    // Some sources take a name twice.
    if (name !== '' && names.includes(name)) no('unknown');
    const mark = 2 * names.length;
    names.push(name);
    return row([one({ mark }), inside(), one({ mark: mark + 1 })]);
  };

  const atom = (): Piece | null => {
    const two = source.slice(at, at + 2);
    const check = { '\\b': atEdge, '\\A': atBegin, '\\z': atEnd }[two];
    if (check !== undefined || two === '\\B') {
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
        return take(COUNT) === null ? taking([single(letter())]) : no('wrong');
    }
  };

  const repeat = (): readonly [number, number] | null => {
    const counted = take(COUNT);
    if (counted !== null) {
      const min = Number(counted[1]);
      const max = counted[2] === undefined ? min : Number(counted[3] ?? Infinity);
      const isRight = min <= MOST_COUNT && min <= max && (max <= MOST_COUNT || max === Infinity);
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
  if (how.isText === true) {
    const all: Piece[] = [];
    while (at < source.length) all.push(taking([single(letter())]));
    return { piece: row(all), names };
  }
  const whole = alternatives(true);
  if (at < source.length) no('wrong');
  return { piece: row([whole]), names };
}

// --- matching ---

/** What a way has gone through, the last mark first. */
interface Trail {
  readonly mark: number;
  readonly at: number;
  readonly before: Trail | null;
}

/** The ways at one place, the one to prefer first. */
interface Ways {
  n: number;
  readonly states: Int32Array;
  readonly trails: (Trail | null)[];
}

export class Matcher {
  readonly #states: readonly State[];
  readonly #names: readonly string[];
  /** The common letters that a match may begin with. */
  readonly #first = new Uint8Array(128);
  #mayBeEmpty = false;
  /** When each state was last come to, so that it is gone into once at a place. */
  readonly #seen: Int32Array;
  #turn = 0;
  #now: Ways;
  #next: Ways;

  constructor(source: string, how: How, _mostTurns?: number) {
    const { piece: all, names } = read(source, how);
    const states: State[] = [];
    all.write(states);
    states.push(state({}));
    this.#states = states;
    this.#names = names;
    this.#seen = new Int32Array(states.length);
    const ways = () => ({ n: 0, states: new Int32Array(states.length), trails: [] });
    this.#now = ways();
    this.#next = ways();
    const seen = new Set<number>();
    const go = (k: number): void => {
      const s = states[k];
      if (s === undefined || seen.has(k)) return;
      seen.add(k);
      s.letters?.common.forEach((x, c) => (this.#first[c] ||= x));
      if (s.to < 0) this.#mayBeEmpty = true;
      else if (s.letters === null) for (const x of [s.to, s.or]) go(x);
    };
    go(0);
  }

  get size(): number {
    return this.#states.length;
  }

  /** Whether it is anywhere in a text. */
  isIn(text: string, budget: Budget): boolean {
    return this.#run(text, 0, text.length, budget) !== null;
  }

  /** The places that it has in the first letters of a text, without empty ones. */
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

  /** The groups of a text that it fits from begin to end, by number and by name; else null. */
  groupsOf(text: string, budget: Budget): ReadonlyMap<string, string> | null {
    const found = this.#run(text, 0, text.length, budget, true);
    if (found === null) return null;
    const marks = new Map<number, number>();
    for (let t: Trail | null = found.trail; t !== null; t = t.before)
      if (!marks.has(t.mark)) marks.set(t.mark, t.at);
    const out = new Map([['0', text]]);
    this.#names.forEach((name, k) => {
      const end = marks.get(2 * k + 1);
      if (end === undefined) return;
      const own = text.slice(marks.get(2 * k), end);
      out.set(String(k), own);
      if (name !== '') out.set(name, own);
    });
    return out;
  }

  /** Goes on from a state to all that are reached without a letter. */
  #add(ways: Ways, k: number, text: string, at: number, trail: Trail, budget: Budget): void {
    budget.left--;
    if (this.#seen[k] === this.#turn) return;
    this.#seen[k] = this.#turn;
    const s = this.#states[k] as State;
    if (s.letters !== null || s.to < 0) {
      ways.states[ways.n] = k;
      ways.trails[ways.n++] = trail;
      return;
    }
    if (s.check?.(text, at) === false) return;
    this.#add(
      ways,
      s.to,
      text,
      at,
      s.mark < 0 ? trail : { mark: s.mark, at, before: trail },
      budget,
    );
    if (s.or >= 0) this.#add(ways, s.or, text, at, trail, budget);
  }

  /** The first match from a place on, in the letters before another; `isWhole`: only one of all letters. */
  #run(
    text: string,
    from: number,
    to: number,
    budget: Budget,
    isWhole = false,
  ): { readonly trail: Trail; readonly end: number } | null {
    let found: { trail: Trail; end: number } | null = null;
    this.#now.n = 0;
    this.#turn++;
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
      this.#turn++;
      const then = at + (c > 0xffff ? 2 : 1);
      for (let i = 0; i < now.n; i++) {
        budget.left--;
        const s = this.#states[now.states[i] as number] as State;
        const trail = now.trails[i] as Trail;
        if (s.letters === null) {
          if (isWhole && at < to) continue;
          found = { trail, end: at };
          // The ways after this one are worse.
          break;
        }
        if (c < 0) {
          // A better way would go on behind the cut.
          if (to < text.length) return null;
        } else if (c < 128 ? s.letters.common[c] === 1 : s.letters.takes(c))
          this.#add(next, s.to, text, then, trail, budget);
      }
      if (c < 0) return found;
      this.#now = next;
      this.#next = now;
      at = then;
    }
  }
}

/** Patterns are asked for again with each value and each line. */
const known = new Map<string, Matcher | Refusal>();
const MOST_KNOWN = 50;

export function matcherOf(source: string, how: How = {}): Matcher | Refusal {
  const key = `${JSON.stringify(how)}${source}`;
  let m = known.get(key);
  if (m === undefined) {
    try {
      m = new Matcher(source, how);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      m = e.why;
    }
    if (known.size >= MOST_KNOWN) known.clear();
    known.set(key, m);
  }
  return m;
}

/** A plain text, looked for as it is. */
export const textOf = (_source: string, _anyCase = false): Pick<Matcher, 'places'> => ({
  places: () => [],
});
