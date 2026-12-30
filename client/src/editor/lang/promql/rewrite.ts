/**
 * Changes of a PromQL text by its pieces, and the proof that nothing else changed (T09-020 rule 2). A `Draft` collects what
 * happens to which piece, writes brackets only where the order would change, keeps comments, reads the new text and
 * compares its syntax tree with the old one that has just these changes.
 */
import type { SyntaxNode } from '@lezer/common';
import type { Span, Splice } from '../change';
import { childrenOf, readProm, type PromNode, type PromReading } from './read';

/** A step that was set for the person, by the place of its name. */
export interface AutoStep extends Span {
  readonly fn: string;
  /** `kind`: the type of the metric needs it. `many`: too many lines without. `group`: it holds the labels to group by. */
  readonly why: 'kind' | 'many' | 'group';
}

/** How tightly signs bind, from `or` to a piece that needs no brackets anywhere. */
const TIGHT: Readonly<Record<string, number>> = {
  or: 1,
  and: 2,
  unless: 2,
  '==': 3,
  '!=': 3,
  '<=': 3,
  '<': 3,
  '>=': 3,
  '>': 3,
  '+': 4,
  '-': 4,
  '*': 5,
  '/': 5,
  '%': 5,
  atan2: 5,
  '^': 6,
};
export const ATOM = 9;
const LOOSE = 0;
export const tightOf = (sign: string): number => TIGHT[sign] ?? LOOSE;

/** How tightly a piece holds together, brackets round it left out. */
export function tightness(n: PromNode): number {
  if (n.kind === 'binary') return tightOf(n.fn);
  if (n.kind === 'hand') return n.why === 'variable' ? ATOM : n.why === 'minus' ? 5 : LOOSE;
  return n.kind === 'number' && /^[-+]/.test(n.text) ? 5 : ATOM;
}

/** How tight a piece must be to stand at the place of `child` without brackets. */
function needAt(parent: PromNode | null, child: PromNode): number {
  if (parent === null) return LOOSE;
  if (parent.kind === 'binary') {
    const t = tightOf(parent.fn);
    return (child === parent.right) !== (parent.fn === '^') ? t + 1 : t;
  }
  if (parent.kind === 'hand') return ATOM;
  return parent.kind === 'range' && parent.sub !== null && child === parent.of ? ATOM : LOOSE;
}

/** Something put round a piece. */
export interface Wrap {
  readonly before: string;
  readonly after: string;
  /** How tight the piece must be inside, and how tight the whole is. Both default to those of `f(…)`. */
  readonly need?: number;
  readonly tight?: number;
  /** It is set for the person; `before` begins with its name. */
  readonly auto?: AutoStep['why'];
}

export class WouldChange extends Error {}

const slice = (text: string, s: Span) => text.slice(s.from, s.to);
const key = (s: Span) => `${s.from}:${s.to}`;
const HOLE = /^hole_(\d+)_$/;

/** The syntax tree as a text, without spaces, comments and brackets. Pieces in `known` are given. */
function shapeOf(
  found: SyntaxNode,
  r: PromReading,
  known: (n: SyntaxNode) => string | undefined,
): string {
  const { text } = r;
  const n = r.resolve(found);
  const k = known(n);
  if (k !== undefined) return k;
  if (n.name === 'ParenExpr') {
    const inner = n.getChild('Expr');
    return inner === null ? '' : shapeOf(inner, r, known);
  }
  let out = '';
  let some = false;
  for (let c = n.firstChild; c !== null; c = c.nextSibling) {
    some = true;
    if (c.name !== 'LineComment') out += shapeOf(c, r, known);
  }
  return some ? `${n.name}(${out})` : `${n.name}<${slice(text, n)}>`;
}

/** The shape of a text in which `hole_0_` stands for the first of `holes`. */
function shapeOfText(text: string, holes: readonly string[]): string {
  const r = readProm(text);
  if (r.root === null || r.top === null) throw new WouldChange();
  return shapeOf(r.top, r, (n) => {
    if (n.name !== 'VectorSelector') return undefined;
    const m = HOLE.exec(slice(text, n));
    return m === null ? undefined : holes[Number(m[1])];
  });
}

interface NewStep {
  readonly fn: string;
  /** The splice that has it, and where in it. */
  readonly splice: Splice;
  readonly at: number;
  readonly why: AutoStep['why'];
}

export interface Drafted {
  readonly text: string;
  readonly splices: readonly Splice[];
  readonly auto: readonly AutoStep[];
  readonly reading: PromReading;
}

export class Draft {
  readonly reading: PromReading;
  readonly #auto: readonly AutoStep[];
  readonly #own = new Map<PromNode, Splice[]>();
  readonly #wraps = new Map<PromNode, Wrap[]>();
  readonly #lifts = new Map<PromNode, PromNode>();
  readonly #replaced = new Map<PromNode, { text: string; tight: number }>();
  readonly #theirs = new Set<PromNode>();
  readonly #touched = new Set<PromNode>();
  readonly #parents: ReadonlyMap<PromNode, PromNode>;
  #splices: Splice[] = [];
  #steps: NewStep[] = [];

  constructor(reading: PromReading, auto: readonly AutoStep[]) {
    this.reading = reading;
    this.#auto = auto;
    this.#parents = parentsOf(reading.root);
  }

  /** Changes the own text of a piece, not that of the pieces in it. */
  own(n: PromNode, from: number, to: number, insert: string): void {
    const list = this.#own.get(n) ?? [];
    list.push({ from, to, insert });
    this.#own.set(n, list);
  }

  /** Puts something round a piece, and round what was put round it before. */
  wrap(n: PromNode, w: Wrap): void {
    this.#wraps.set(n, [...(this.#wraps.get(n) ?? []), w]);
  }

  /** The step goes and `child`, a piece in it, takes its place. */
  lift(n: PromNode, child: PromNode): void {
    this.#lifts.set(n, child);
  }

  replace(n: PromNode, text: string, tight = ATOM): void {
    this.#replaced.set(n, { text, tight });
  }

  /** The person changed this step, so it isn't one set for them any more. */
  theirs(n: PromNode): void {
    this.#theirs.add(n);
  }

  get isEmpty(): boolean {
    return [this.#own, this.#wraps, this.#lifts, this.#replaced].every((m) => m.size === 0);
  }

  /** Whether something in or at `n` changes. */
  #mark(n: PromNode): boolean {
    let some =
      this.#own.has(n) || this.#wraps.has(n) || this.#lifts.has(n) || this.#replaced.has(n);
    for (const c of childrenOf(n)) if (this.#mark(c)) some = true;
    if (some) this.#touched.add(n);
    return some;
  }

  /**
   * Writes the changes of `n`, whose place needs `need`, and gives the shape it must have and how tight it is then.
   * `drop`: brackets round it that aren't needed go.
   */
  #emit(n: PromNode, need: number, drop = false): { shape: string; tight: number } {
    const { text } = this.reading;
    const wraps = this.#wraps.get(n) ?? [];
    const replaced = this.#replaced.get(n);
    const own = replaced?.tight ?? tightness(n);
    const bracketed = n.outer.from < n.from && !(drop && wraps.length === 0 && own >= need);
    const start = bracketed ? n.outer : n;
    if (!bracketed && n.outer.from < n.from)
      this.#splices.push({ from: n.outer.from, to: n.from, insert: '' });
    const slot = this.#splices.length;
    const inner = bracketed ? LOOSE : (wraps[0]?.need ?? need);

    let shape: string;
    let tight: number;
    const lifted = this.#lifts.get(n);
    if (replaced !== undefined) {
      this.#splices.push({ from: n.from, to: n.to, insert: replaced.text });
      shape = shapeOfText(replaced.text, []);
      tight = replaced.tight;
    } else if (lifted !== undefined) {
      let last = lifted;
      for (let next = this.#lifts.get(last); next !== undefined; next = this.#lifts.get(last))
        last = next;
      // Brackets that the step needed go with it.
      const parent = this.#parents.get(last) ?? n;
      const dropped = needAt(parent, last) > tightness(last);
      this.#splices.push({ from: n.from, to: last.outer.from, insert: '' });
      ({ shape, tight } = this.#emit(last, inner, dropped));
      this.#splices.push({ from: last.outer.to, to: n.to, insert: '' });
    } else {
      shape = this.#body(n);
      tight = tightness(n);
    }
    if (bracketed) tight = ATOM;

    let before = '';
    let after = '';
    const starts: { fn: string; back: number; why: AutoStep['why'] }[] = [];
    const around = (b: string, a: string) => {
      before = b + before;
      after += a;
    };
    const bracket = (least: number) => {
      if (tight >= least) return;
      around('(', ')');
      tight = ATOM;
    };
    for (const w of wraps) {
      bracket(w.need ?? LOOSE);
      around(w.before, w.after);
      const fn = /^\w+/.exec(w.before)?.[0] ?? '';
      if (w.auto !== undefined) starts.push({ fn, back: before.length, why: w.auto });
      tight = w.tight ?? ATOM;
      shape = shapeOfText(`${w.before}(hole_0_)${w.after}`, [shape]);
    }
    bracket(need);
    if (before !== '' || after !== '') {
      const splice = { from: start.from, to: start.from, insert: before };
      this.#splices.splice(slot, 0, splice);
      for (const x of starts.reverse())
        this.#steps.push({ fn: x.fn, splice, at: before.length - x.back, why: x.why });
      this.#splices.push({ from: start.to, to: start.to, insert: after });
    }
    if (!bracketed && n.outer.from < n.from)
      this.#splices.push({ from: n.to, to: n.outer.to, insert: '' });
    return { shape, tight };
  }

  /** The node of the syntax tree for a piece, without brackets. */
  #node(n: PromNode): SyntaxNode {
    let s: SyntaxNode | null = this.reading.top;
    for (;;) {
      while (s !== null && s.to <= n.from) s = s.nextSibling;
      if (s === null) throw new WouldChange();
      s = this.reading.resolve(s);
      if (s.type.is('Expr') && s.from === n.from && s.to === n.to) return s;
      s = s.firstChild;
    }
  }

  /** The changes inside a piece that stays, and its shape. */
  #body(n: PromNode): string {
    const { text } = this.reading;
    const own = (this.#own.get(n) ?? []).toSorted((a, b) => a.from - b.from || a.to - b.to);
    // A piece inside a stretch that is replaced goes with it.
    const kids = childrenOf(n).filter(
      (c) => !own.some((s) => s.from <= c.from && c.to <= s.to && s.to > s.from),
    );
    const shapes = new Map<string, string>();
    const holes: string[] = [];
    let made = '';
    let at = n.from;
    const pass = (s: Splice) => {
      made += text.slice(at, s.from) + s.insert;
      at = s.to;
      this.#splices.push(s);
    };
    let k = 0;
    for (const c of kids) {
      for (; k < own.length && (own[k]?.from ?? 0) <= c.outer.from; k++) {
        const s = own[k];
        if (s !== undefined) pass(s);
      }
      if (!this.#touched.has(c)) continue;
      const { shape } = this.#emit(c, needAt(n, c));
      shapes.set(key(c), shape);
      made += `${text.slice(at, c.outer.from)}(hole_${holes.length}_)`;
      holes.push(shape);
      at = c.outer.to;
    }
    for (; k < own.length; k++) {
      const s = own[k];
      if (s !== undefined) pass(s);
    }
    if (own.length === 0) return shapeOf(this.#node(n), this.reading, (s) => shapes.get(key(s)));
    return shapeOfText(made + text.slice(at, n.to), holes);
  }

  /** The new text. Throws `WouldChange` when it doesn't read as the old one with just these changes. */
  finish(): Drafted {
    const { reading } = this;
    const { text, root, comments } = reading;
    if (root === null) throw new WouldChange();
    this.#splices = [];
    this.#steps = [];
    if (!this.#mark(root)) return { text, splices: [], auto: this.#auto, reading };
    const expected = this.#emit(root, LOOSE).shape;

    // One splice for those that touch, so that no comment is lost or takes in what follows it.
    const joined: {
      from: number;
      to: number;
      insert: string;
      starts: Omit<NewStep, 'splice'>[];
    }[] = [];
    for (const s of this.#splices) {
      let last = joined.at(-1);
      if (last?.to !== s.from) {
        last = { from: s.from, to: s.from, insert: '', starts: [] };
        joined.push(last);
      }
      for (const x of this.#steps)
        if (x.splice === s) last.starts.push({ ...x, at: last.insert.length + x.at });
      last.insert += s.insert;
      last.to = s.to;
    }
    let out = '';
    let at = 0;
    const splices: Splice[] = [];
    const auto: AutoStep[] = [];
    const moved = (p: number) =>
      p + splices.reduce((d, s) => (s.to <= p ? d + s.insert.length - (s.to - s.from) : d), 0);
    for (const s of joined) {
      let insert = s.insert;
      const ends = comments.some((c) => c.to === s.from);
      const kept = comments.filter((c) => s.from <= c.from && c.to <= s.to);
      let push = 0;
      if (ends && !insert.startsWith('\n') && (insert !== '' || s.to > s.from)) {
        insert = `\n${insert}`;
        push = 1;
      }
      for (const c of kept) {
        const spaced = /(?:^|\s)$/.test(insert === '' ? text.slice(0, s.from) : insert);
        insert += `${spaced ? '' : ' '}${slice(text, c)}\n`;
      }
      out += text.slice(at, s.from);
      for (const x of s.starts) {
        const from = out.length + push + x.at;
        auto.push({ fn: x.fn, from, to: from + x.fn.length, why: x.why });
      }
      out += insert;
      at = s.to;
      if (insert !== text.slice(s.from, s.to)) splices.push({ from: s.from, to: s.to, insert });
    }
    out += text.slice(at);
    const theirs = new Set([...this.#theirs].map((n) => ('nameAt' in n ? n.nameAt?.from : -1)));
    for (const a of this.#auto) {
      if (theirs.has(a.from) || joined.some((s) => s.from < a.to && s.to > a.from)) continue;
      const from = moved(a.from);
      auto.push({ ...a, from, to: from + a.to - a.from });
    }
    const next = readProm(out);
    if (next.root === null || next.top === null) throw new WouldChange();
    if (shapeOf(next.top, next, () => undefined) !== expected) throw new WouldChange();
    return { text: out, splices, auto: auto.sort((a, b) => a.from - b.from), reading: next };
  }
}

/** The step round each piece. */
export function parentsOf(root: PromNode | null): ReadonlyMap<PromNode, PromNode> {
  const out = new Map<PromNode, PromNode>();
  const walk = (n: PromNode) => {
    for (const c of childrenOf(n)) {
      out.set(c, n);
      walk(c);
    }
  };
  if (root !== null) walk(root);
  return out;
}
