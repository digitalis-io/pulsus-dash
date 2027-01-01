/**
 * How long the browser may take over somebody's pattern, told from the pattern alone. The sources' engines go through a text
 * once; the browser's tries every way, and for `(a+)+$` these double with each letter. So a pattern of a person is run here
 * only when its shape bounds the work, and not at all when this reader doesn't know a piece of it.
 *
 * A pattern is read as its paths: one for each choice of its alternatives. In a path no repeat is inside of another. Two
 * repeats that take the same letters, without something between them that the first can't take, share these out in every way:
 * each such repeat is one more power of the text's length.
 */

interface Item {
  /** The letters that it takes: a bit for each of ASCII, and one for all others. */
  readonly takes: bigint;
  /** It can't be left out. */
  readonly must: boolean;
  /** It takes more or fewer. */
  readonly varies: boolean;
}
type Path = readonly Item[];

const MOST_LETTERS = 500;
const MOST_PATHS = 64;
/** A group that stands so often is read as written out. */
const MOST_TIMES = 10;
const OTHERS = 128n;
const SAMPLES = ['\u00a0', 'é', '€', '中', '\u2028'];

class Unknown extends Error {}

function takesOf(atom: string): bigint {
  // One letter, in any case, and the end of a line too: rather too much than too little.
  const one = new RegExp(`^(?:${atom})$`, 'is');
  let bits = 0n;
  for (let c = 0; c < 128; c++) if (one.test(String.fromCharCode(c))) bits |= 1n << BigInt(c);
  // eslint-disable-next-line no-control-regex -- whether all of it is ASCII
  if (!/^[\x00-\x7f]*$/.test(atom) || SAMPLES.some((s) => one.test(s))) bits |= 1n << OTHERS;
  return bits;
}

const CLASS = /\[\^?(?:\\(?:[dDwWsStnrfv]|[^A-Za-z0-9])|[^\]\\[])+\]/y;
const ESCAPE = /\\(?:[dDwWsStnrfv]|[^A-Za-z0-9])/y;
const TIMES = /[*+?]|\{(\d+)(,?)(\d*)\}/y;

class Reader {
  private at = 0;
  private readonly s: string;

  constructor(s: string) {
    this.s = s;
  }

  read(): readonly Path[] {
    const paths = this.choice();
    if (this.at < this.s.length) throw new Unknown();
    return paths;
  }

  private take(r: RegExp): RegExpExecArray | null {
    r.lastIndex = this.at;
    const m = r.exec(this.s);
    if (m !== null) this.at += m[0].length;
    return m;
  }

  private choice(): readonly Path[] {
    const all = [...this.row()];
    while (this.s[this.at] === '|') {
      this.at++;
      all.push(...this.row());
    }
    if (all.length > MOST_PATHS) throw new Unknown();
    return all;
  }

  private row(): readonly Path[] {
    let paths: readonly Path[] = [[]];
    while (this.at < this.s.length && !'|)'.includes(this.s[this.at] ?? '')) {
      const next = this.piece();
      if (paths.length * next.length > MOST_PATHS) throw new Unknown();
      paths = paths.flatMap((p) => next.map((n) => [...p, ...n]));
    }
    return paths;
  }

  private piece(): readonly Path[] {
    const c = this.s[this.at] ?? '';
    if (c === '^' || c === '$' || this.take(/\\[bB]/y) !== null) {
      if (c !== '\\') this.at++;
      if (this.take(TIMES) !== null) throw new Unknown();
      return [[]];
    }
    const isGroup = this.take(/\((?:\?:|\?<[A-Za-z]\w*>|(?!\?))/y) !== null;
    let paths: readonly Path[];
    if (isGroup) {
      paths = this.choice();
      if (this.s[this.at++] !== ')') throw new Unknown();
    } else {
      const atom = this.take(CLASS) ?? this.take(ESCAPE) ?? this.take(/[^\\[(*+?]/y);
      if (atom === null) throw new Unknown();
      const source = atom[0] === '{' ? '\\{' : atom[0];
      paths = [[{ takes: takesOf(source), must: true, varies: false }]];
    }
    const times = this.take(TIMES);
    if (times === null) return paths;
    // As few as possible: the same work, in another order.
    this.take(/\?/y);
    const [sign, from, comma, to] = times;
    const min = sign === '+' ? 1 : Number(from ?? 0);
    const max =
      sign === '?'
        ? 1
        : from === undefined
          ? Infinity
          : comma === ''
            ? min
            : Number(to || Infinity);
    return this.often(paths, isGroup, min, max);
  }

  private often(
    paths: readonly Path[],
    isGroup: boolean,
    min: number,
    max: number,
  ): readonly Path[] {
    if (!isGroup)
      return paths.map((p) => p.map((x) => ({ ...x, must: min > 0, varies: max > min })));
    if (max === 1) return min === 1 ? paths : [[], ...paths];
    if (max === min) {
      if (max > MOST_TIMES || paths.length ** max > MOST_PATHS) throw new Unknown();
      let all: readonly Path[] = [[]];
      for (let i = 0; i < max; i++) all = all.flatMap((p) => paths.map((n) => [...p, ...n]));
      return all;
    }
    // Round plain text alone.
    const [only, ...others] = paths;
    if (only === undefined || others.length > 0 || only.length === 0 || only.some((x) => x.varies))
      throw new Unknown();
    return [[{ takes: only.reduce((all, x) => all | x.takes, 0n), must: min > 0, varies: true }]];
  }
}

export interface PatternCost {
  /** At one place of a text of n letters it takes up to `each` × n to the power of this. */
  readonly power: number;
  readonly each: number;
}

/** Null: nobody can say, so it isn't run. */
export function patternCost(source: string): PatternCost | null {
  if (source.length > MOST_LETTERS) return null;
  let paths: readonly Path[];
  try {
    paths = new Reader(source).read();
  } catch {
    return null;
  }
  let power = 0;
  let each = 0;
  for (const path of paths) {
    let own = 0;
    let after = 1;
    path.forEach((x, i) => {
      if (!x.varies) return;
      own = Math.max(own, 1);
      const rest = path.slice(i + 1);
      const end = rest.findIndex((y) => y.must && (y.takes & x.takes) === 0n);
      const near = end < 0 ? rest : rest.slice(0, end);
      if (near.some((y) => y.varies && (y.takes & x.takes) !== 0n)) own++;
      // What follows is tried at each letter that it gives back.
      after = Math.max(after, near.length + 1);
    });
    power = Math.max(power, own);
    each += power === 0 ? path.length : after;
  }
  return { power, each: Math.max(1, each) };
}

/** Steps of one search: some milliseconds. */
const MOST_STEPS = 10_000_000;
/** A search that reaches no further than this is of no use. */
const LEAST = 200;

/** How many letters of a text may be searched for it, anywhere in them, `most` at the most; 0: it isn't run. */
export function searchable(source: string, most: number): number {
  const cost = patternCost(source);
  if (cost === null) return 0;
  const n = Math.floor((MOST_STEPS / cost.each) ** (1 / (cost.power + 1)));
  return n >= LEAST ? Math.min(n, most) : 0;
}

/** Whether all of `value` may be tried against it, from its beginning. */
export function canTry(source: string, value: string): boolean {
  const cost = patternCost(source);
  return cost !== null && cost.each * Math.max(1, value.length) ** cost.power <= MOST_STEPS;
}
