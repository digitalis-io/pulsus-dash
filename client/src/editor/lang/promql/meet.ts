/**
 * Whether lines still come through a query once a label is filtered (T09 §4.9): the filters of every side count, also of
 * those that a press doesn't write.
 */
import { canTry } from '../../../security/patternShape';
import { hasLabel, type Facts, type Shared } from './facts';
import { outputs, pairedBy, selectorsIn } from './labels';
import {
  childrenOf,
  isNumber,
  type Binary,
  type Matcher,
  type PromNode,
  type Selector,
} from './read';
import { hasSides, onlyKid, refuse } from './work';

const isPositive = (m: Matcher) => m.op === '=' || m.op === '=~';

/** Patterns that the database reads otherwise than the browser. */
const FOREIGN = /\\[AaCEpPQxz]|\[\[:|\(\?(?!:)/;

/** Whether a filter lets a value through; null when nobody knows here, as with a variable of a board. */
export function lets(m: Matcher, value: string): boolean | null {
  if (m.values !== null) return m.values.includes(value) === isPositive(m);
  if (m.variable || m.value === null || FOREIGN.test(m.value)) return null;
  // One that the browser could take for ever over.
  if (!canTry(m.value, value)) return null;
  try {
    return new RegExp(`^(?:${m.value})$`, 's').test(value) === isPositive(m);
  } catch {
    return null;
  }
}

/** A value that is about to be asked for, or turned off, on some of the selectors. */
export interface Press {
  readonly value: string;
  readonly not: boolean;
  readonly on: readonly Selector[];
}

/**
 * What to do with facts that aren't read: `refuse` the edit, take the lines for `there`, or `never` ask, so that only what
 * the text itself says counts.
 */
export type Asking = 'refuse' | 'there' | 'never';

/** The values of one label that come through the pieces of a query, after a press or as it stands. */
export class Lines {
  readonly #facts: Facts;
  readonly #label: string;
  readonly #ask: Asking;
  readonly #press: Press | null;

  constructor(facts: Facts, label: string, ask: Asking, press: Press | null = null) {
    this.#facts = facts;
    this.#label = label;
    this.#ask = ask;
    this.#press = press;
  }

  #own(s: Selector): readonly Matcher[] {
    return s.matchers.filter((m) => m.label === this.#label);
  }

  #pressed(s: Selector): Press | null {
    return this.#press?.on.includes(s) === true ? this.#press : null;
  }

  /** The values that a selector is asked for, or null for any. */
  #asked(s: Selector): readonly string[] | null {
    // Not takes the place of what was asked for.
    if (this.#pressed(s)?.not === true) return null;
    const lists = this.#own(s).flatMap((m) =>
      isPositive(m) && m.values !== null ? [m.values] : [],
    );
    const [first, ...rest] = lists;
    if (first === undefined) return null;
    return [...new Set(first)].filter((v) => rest.every((r) => r.includes(v)));
  }

  /** The values that a selector is asked not to have. */
  #turnedOff(s: Selector): readonly string[] {
    const own = this.#own(s).flatMap((m) => (isPositive(m) ? [] : (m.values ?? [])));
    const p = this.#pressed(s);
    return [...new Set(p?.not === true ? [...own, p.value] : own)].filter((v) => v !== '');
  }

  #allows(s: Selector, value: string): boolean {
    const p = this.#pressed(s);
    if (p !== null) return p.not ? !this.#turnedOff(s).includes(value) : value === p.value;
    const all = this.#own(s).map((m) => lets(m, value));
    if (all.includes(false)) return false;
    // A value that was chosen may be none that the variable stands for.
    if (all.includes(null) && this.#press?.not === false) refuse('hand');
    return true;
  }

  #found(s: Selector, value: string): boolean {
    if (this.#ask === 'never') return true;
    const count = this.#facts.seriesWith(s.index, this.#label, value);
    if (count === null) return this.#ask === 'refuse' ? refuse('labelsUnknown') : true;
    return count > 0;
  }

  #isPaired(n: Binary): boolean {
    const known = pairedBy(n, this.#label, this.#facts);
    return known ?? (this.#ask === 'refuse' ? refuse('labelsUnknown') : false);
  }

  #has(s: Selector): boolean {
    return hasLabel(s, this.#label, this.#facts) !== false;
  }

  /** The piece in `n` that its lines have the label from. */
  #source(n: Binary): PromNode {
    if (isNumber(n.right)) return n.left;
    if (isNumber(n.left)) return n.right;
    if (n.group === null) return selectorsIn(n.left).some((s) => this.#has(s)) ? n.left : n.right;
    const [many, one] = n.group.many === 'left' ? [n.left, n.right] : [n.right, n.left];
    return n.group.labels?.names.includes(this.#label) === true ? one : many;
  }

  /** Whether lines with this value come out of a piece. */
  comes(n: PromNode, value: string): boolean {
    if (n.kind === 'selector')
      return this.#has(n) && this.#allows(n, value) && this.#found(n, value);
    if (hasSides(n)) {
      if (n.fn === 'or') return this.comes(n.left, value) || this.comes(n.right, value);
      if (n.fn === 'unless') return this.comes(n.left, value) && !this.#takes(n, value);
      if (this.#isPaired(n)) return this.comes(n.left, value) && this.comes(n.right, value);
      return this.comes(this.#source(n), value);
    }
    const kid = onlyKid(n);
    return kid === null || this.comes(kid, value);
  }

  /** The values that can come out of a piece, as far as they are named; null for any. */
  #named(n: PromNode): readonly string[] | null {
    if (n.kind === 'selector') return this.#has(n) ? this.#asked(n) : [];
    if (hasSides(n)) {
      if (n.fn === 'or') {
        const [l, r] = [this.#named(n.left), this.#named(n.right)];
        return l === null || r === null ? null : [...l, ...r];
      }
      if (n.fn === 'unless') return this.#named(n.left);
      if (this.#isPaired(n)) return this.#named(n.left) ?? this.#named(n.right);
      return this.#named(this.#source(n));
    }
    const kid = onlyKid(n);
    return kid === null ? null : this.#named(kid);
  }

  /** The selectors that the lines of a piece have the label from. */
  #sources(n: PromNode): readonly Selector[] {
    if (n.kind === 'selector') return this.#has(n) ? [n] : [];
    if (hasSides(n)) {
      if (n.fn === 'or') return [...this.#sources(n.left), ...this.#sources(n.right)];
      return this.#sources(n.fn === 'unless' ? n.left : this.#source(n));
    }
    const kid = onlyKid(n);
    return kid === null ? [] : this.#sources(kid);
  }

  /** How many values two selectors have, and share, under their own filters; null when it isn't read. */
  shared(s: Selector, t: Selector): Shared | null {
    const has = (x: Selector, v: string) => this.#allows(x, v) && this.#found(x, v);
    const [mine, theirs] = [this.#asked(s), this.#asked(t)];
    const all = this.#facts.shared(this.#label, s.index, t.index);
    if (all === null) return null;
    const off = [...new Set([...this.#turnedOff(s), ...this.#turnedOff(t)])];
    const count = (x: Selector, named: readonly string[] | null, whole: number) =>
      named === null
        ? whole - this.#turnedOff(x).filter((v) => this.#found(x, v)).length
        : named.filter((v) => has(x, v)).length;
    const named = mine ?? theirs;
    return {
      both:
        named === null
          ? all.both - off.filter((v) => this.#found(s, v) && this.#found(t, v)).length
          : named.filter((v) => has(s, v) && has(t, v)).length,
      left: count(s, mine, all.left),
      right: count(t, theirs, all.right),
    };
  }

  /** Whether a filter that isn't a list may let through just the value that is turned off: nobody can tell here. */
  #mayHaveOnly(s: Selector): boolean {
    const p = this.#press;
    if (p?.not !== true || p.on.includes(s)) return false;
    const open = this.#own(s).filter((m) => m.values === null);
    return open.length > 0 && open.every((m) => lets(m, p.value) !== false);
  }

  /** Whether any line of two sides that are paired by the label still finds its partner. */
  #meets(n: Binary): boolean {
    const named = this.#named(n.left) ?? this.#named(n.right);
    if (named !== null) return named.some((v) => this.comes(n.left, v) && this.comes(n.right, v));
    if (this.#ask === 'never') return true;
    const [ls, rs] = [this.#sources(n.left), this.#sources(n.right)];
    if (ls.length === 0 || rs.length === 0) return true;
    if ([...ls, ...rs].some((s) => this.#mayHaveOnly(s))) refuse('hand');
    return ls.some((s) =>
      rs.some((t) => {
        const both = this.shared(s, t);
        if (both === null) return this.#ask === 'refuse' ? refuse('labelsUnknown') : true;
        return both.both > 0;
      }),
    );
  }

  /** The selectors of `a unless b` when the label alone decides which lines go: it alone pairs, or both are the same series. */
  #deciding(n: Binary): readonly [Selector, Selector] | null {
    const [left, ...others] = selectorsIn(n.left);
    const [right, ...more] = selectorsIn(n.right);
    if (left === undefined || right === undefined || others.length > 0 || more.length > 0)
      return null;
    if (!this.#has(left) || !this.#has(right) || !this.#isPaired(n)) return null;
    if (n.match?.how === 'on') return n.match.names.length === 1 ? [left, right] : null;
    const rest = (s: Selector) =>
      s.matchers
        .filter((m) => m.label !== this.#label && m.label !== '__name__')
        .map((m) => `${m.label}${m.op}${m.value ?? ''}`);
    const mine = rest(left);
    // Lines with other labels never meet.
    const labels = this.#facts
      .labelsOf(left.metric ?? '')
      ?.filter((l) => n.match?.names.includes(l) !== true);
    const has = (side: PromNode, l: string) => outputs(side, l, this.#facts);
    if (labels?.every((l) => has(n.left, l) === has(n.right, l)) !== true) return null;
    return left.metric === right.metric && rest(right).every((f) => mine.includes(f))
      ? [left, right]
      : null;
  }

  /** Whether the second side of `unless` takes all lines with a value away. */
  #takes(n: Binary, value: string): boolean {
    // By the text alone nobody knows that the second side has the value.
    return this.#ask !== 'never' && this.#deciding(n) !== null && this.comes(n.right, value);
  }

  #leaves(n: Binary): boolean {
    const both = this.#ask === 'never' ? null : this.#deciding(n);
    if (both === null) return true;
    const [left, right] = both;
    const stays = (v: string) => this.comes(n, v);
    const named = this.#asked(left);
    if (named !== null) return named.some(stays);
    if (this.#turnedOff(right).some(stays)) return true;
    const theirs = this.#asked(right);
    if (theirs === null) {
      // What only the first side has stays.
      const all = this.#facts.shared(this.#label, left.index, right.index);
      if (all === null) return this.#ask === 'refuse' ? refuse('labelsUnknown') : true;
      const off = this.#turnedOff(left).filter(
        (v) => this.#found(left, v) && !this.#found(right, v),
      );
      return all.left - all.both > off.length;
    }
    const gone = [...this.#turnedOff(left), ...theirs.filter((v) => this.comes(right, v))];
    const under = this.#facts.seriesUnder(left.index, this.#label);
    const counts = [...new Set(gone)].map((v) =>
      this.#facts.seriesWith(left.index, this.#label, v),
    );
    if (under === null || counts.includes(null))
      return this.#ask === 'refuse' ? refuse('labelsUnknown') : true;
    return counts.reduce<number>((sum, c) => sum - (c ?? 0), under) > 0;
  }

  /** Whether a sign with two sides gives any line, as far as the label decides it: after a press, lines with its value. */
  gives(n: Binary): boolean {
    const isSign = n.fn !== 'or' && n.fn !== 'unless';
    if (isSign && !this.#isPaired(n)) return true;
    const p = this.#press;
    if (p?.not === false) {
      if (isSign) return this.comes(n.left, p.value) && this.comes(n.right, p.value);
      // On the second side the value takes lines away.
      const isLeft = selectorsIn(n.left).some((s) => p.on.includes(s));
      if (n.fn === 'unless' && isLeft) return this.#deciding(n) === null || this.comes(n, p.value);
    }
    if (n.fn === 'or') return true;
    return isSign ? this.#meets(n) : this.#leaves(n);
  }

  /** Whether a piece gives nothing, as far as the label decides it. */
  isEmpty(n: PromNode): boolean {
    // It is there to tell that there is nothing.
    if ((n.kind === 'call' || n.kind === 'range') && n.fn.startsWith('absent')) return false;
    if (hasSides(n)) {
      if (n.fn === 'or') return this.isEmpty(n.left) && this.isEmpty(n.right);
      if (this.isEmpty(n.left) || (n.fn !== 'unless' && this.isEmpty(n.right))) return true;
      return !this.gives(n);
    }
    return childrenOf(n).some((c) => this.isEmpty(c));
  }
}
