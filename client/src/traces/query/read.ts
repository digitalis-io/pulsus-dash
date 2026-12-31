/**
 * A reader for trace queries (SRF-084, T09-024): the conditions of a TraceQL text, each with its place. The text is the
 * only query; every control is a reading of it, and every press an edit of it (`edit.ts`). What isn't understood is a part
 * "written by hand", kept as it is and never half read: a condition of another form, two joined by `||`, what follows a
 * `|`, or all of the text. It never throws, and says nothing about whether the source takes the query (T09-002).
 */
import { listOf, unquote } from '../../editor/lang/strings';
import { lexTraceQL, type TraceToken } from '../../editor/lang/traceql/lexer';
import { fieldAt, hasVariable, sameField, takes, takesSize, takesText, type Field } from './field';
import { KINDS, STATUSES, valueOf, type Value } from './value';

/** A stretch of a text: UTF-16 offsets, `to` excluded. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

export interface Bound {
  readonly value: Value;
  /** The value itself is inside. */
  readonly closed: boolean;
}

export type Condition =
  /** One of the values; with `not` another one than these. Null: the step hasn't got it; so "not null" is "has it". */
  | {
      readonly kind: 'is';
      readonly field: Field;
      readonly not: boolean;
      readonly values: readonly (Value | null)[];
    }
  | {
      readonly kind: 'contains';
      readonly field: Field;
      readonly not: boolean;
      readonly text: string;
    }
  /** A pattern that the whole text meets. No control writes one. */
  | {
      readonly kind: 'matches';
      readonly field: Field;
      readonly not: boolean;
      readonly pattern: string;
    }
  /** Above `min`, below `max`, or both. */
  | {
      readonly kind: 'range';
      readonly field: Field;
      readonly min?: Bound | undefined;
      readonly max?: Bound | undefined;
    }
  /** The step that begins the request. */
  | { readonly kind: 'first' };

export type Range = Extract<Condition, { kind: 'range' }>;

export interface Known extends Span {
  readonly kind: 'condition';
  readonly condition: Condition;
  /** The server puts something else in the place of a piece of it, so its value isn't rewritten. */
  readonly variable: boolean;
}

export interface Hand extends Span {
  readonly kind: 'hand';
  /** Conditions joined by `||`, which need brackets before another is added. */
  readonly either: boolean;
}

export type Item = Known | Hand;

/** `{ … }`: what one step meets. All of them are met by steps of the same request. */
export interface Step extends Span {
  /** Joined by `&&`. */
  readonly items: readonly Item[];
}

/** What is made of a number of the steps. */
export type Numeric = 'sum' | 'avg' | 'min' | 'max' | 'histogram' | 'quantile';

export type Measure =
  /** Steps a second, or steps. */
  | { readonly of: 'rate' | 'count' }
  | { readonly of: Exclude<Numeric, 'quantile'>; readonly field: Field }
  | {
      readonly of: 'quantile';
      readonly field: Field;
      /** 0 to 1. */
      readonly at: readonly number[];
    };

/** Numbers over time instead of traces. */
export interface Count {
  readonly measure: Measure;
  readonly by: readonly Field[];
  /** The `n` highest or lowest lines alone; null: all. */
  readonly keep: { readonly which: 'top' | 'bottom'; readonly n: number } | null;
}

/** What follows the first `|`, that included. */
export type Tail = Span &
  ({ readonly kind: 'count'; readonly count: Count } | { readonly kind: 'hand' });

export interface Reading {
  readonly text: string;
  /** `hand`: nothing of it is read. */
  readonly kind: 'empty' | 'query' | 'hand';
  /** One or more of a `query`. */
  readonly steps: readonly Step[];
  readonly tail: Tail | null;
}

/** What the source calls the first step of a request: it has no parent in the nested sets. */
export const FIRST = 'nestedSetParent < 0';
const PARENT = 'nestedSetParent';

const NUMERIC: Readonly<Record<string, Numeric>> = {
  sum_over_time: 'sum',
  avg_over_time: 'avg',
  min_over_time: 'min',
  max_over_time: 'max',
  histogram_over_time: 'histogram',
  quantile_over_time: 'quantile',
};
/** Without `(?s)` it misses texts of several lines, so that is another pattern. */
const CONTAINS = /^\(\?s\)\.\*([^]+)\.\*$/;

type Tokens = readonly TraceToken[];

const isBrace = (t: TraceToken | undefined): boolean =>
  t?.kind === 'lbrace' || t?.kind === 'rbrace';

/** One comparison, without its place. */
interface Compared {
  readonly condition: Condition;
  readonly variable: boolean;
}

class Reader {
  readonly #text: string;

  constructor(text: string) {
    this.#text = text;
  }

  #word(t: TraceToken | undefined): string {
    return t === undefined ? '' : this.#text.slice(t.from, t.to);
  }

  /** The stretches between the tokens `by` that are in no bracket; null when a bracket or a stretch is amiss. */
  #split(tokens: Tokens, by: string): Tokens[] | null {
    const out: TraceToken[][] = [[]];
    let depth = 0;
    for (const t of tokens) {
      if (t.kind === 'lparen') depth++;
      else if (t.kind === 'rparen' && --depth < 0) return null;
      if (depth === 0 && t.kind === 'op' && this.#word(t) === by) out.push([]);
      else out.at(-1)?.push(t);
    }
    return depth === 0 && out.every((x) => x.length > 0) ? out : null;
  }

  /** The value that these tokens are, all of them; undefined for none. */
  #value(tokens: Tokens): { readonly value: Value | null; readonly variable: boolean } | undefined {
    const [t, more] = tokens;
    const made = (value: Value | null, variable = false) =>
      value === null ? undefined : { value, variable };
    if (t?.kind === 'op' && this.#word(t) === '-') {
      if (more?.kind !== 'number' || more.from !== t.to || tokens.length > 2) return undefined;
      return made(this.#number(`-${this.#word(more)}`));
    }
    if (t === undefined || tokens.length > 1) return undefined;
    const word = this.#word(t);
    switch (t.kind) {
      case 'string': {
        // The source leaves a carriage return out of a raw string.
        const text = word.startsWith('`') && word.includes('\r') ? null : unquote(word);
        return text === null ? undefined : made(valueOf('string', text), hasVariable(word));
      }
      case 'number':
        return made(this.#number(word));
      case 'duration':
        return made(valueOf('duration', word));
      case 'ident':
        if (word === 'nil') return { value: null, variable: false };
        if (word === 'true' || word === 'false') return made(valueOf('bool', word));
        return STATUSES.includes(word) || KINDS.includes(word)
          ? made(valueOf('keyword', word))
          : undefined;
      default:
        return undefined;
    }
  }

  #number = (word: string): Value | null => valueOf(word.includes('.') ? 'float' : 'int', word);

  /** `field op value`, and nothing else. */
  #comparison(tokens: Tokens): Compared | null {
    const [t] = tokens;
    if (t?.kind === 'ident' && this.#word(t) === PARENT) {
      const [op, ...value] = tokens.slice(1).map((x) => this.#word(x));
      const first =
        (op === '<' && value.join(' ') === '0') || (op === '=' && value.join(' ') === '- 1');
      return first ? { condition: { kind: 'first' }, variable: false } : null;
    }
    const at = fieldAt(this.#text, tokens, 0);
    const opAt = at === null ? undefined : tokens[at.next];
    if (at === null || opAt?.kind !== 'op') return null;
    const { field } = at;
    const op = this.#word(opAt);
    const read = this.#value(tokens.slice(at.next + 1));
    if (read === undefined) return null;
    const { value, variable } = read;
    switch (op) {
      case '=':
      case '!=':
        return takes(field, value)
          ? { condition: { kind: 'is', field, not: op === '!=', values: [value] }, variable }
          : null;
      case '=~':
      case '!~': {
        if (value?.type !== 'string' || !takesText(field)) return null;
        return {
          condition: this.#pattern(field, op === '!~', value.value, variable),
          variable,
        };
      }
      case '>':
      case '>=':
      case '<':
      case '<=': {
        if (value === null || !takesSize(field) || !takes(field, value)) return null;
        if (!['int', 'float', 'duration'].includes(value.type)) return null;
        const bound: Bound = { value, closed: op.length === 2 };
        const range: Range = op.startsWith('>')
          ? { kind: 'range', field, min: bound }
          : { kind: 'range', field, max: bound };
        return { condition: range, variable };
      }
      default:
        return null;
    }
  }

  /** What a pattern asks for: a list, a text inside, or itself. */
  #pattern(field: Field, not: boolean, pattern: string, variable: boolean): Condition {
    // `!~` lets no number through, but `!=` a text does, so a list that isn't wanted stays a pattern.
    const list = variable || not ? null : listOf(pattern);
    if (list !== null) {
      const values = list.map((value): Value => ({ type: 'string', value }));
      return { kind: 'is', field, not, values };
    }
    const inner = variable ? undefined : CONTAINS.exec(pattern)?.[1];
    const [text, ...more] = (inner === undefined ? null : listOf(inner)) ?? [];
    return text === undefined || text === '' || more.length > 0
      ? { kind: 'matches', field, not, pattern }
      : { kind: 'contains', field, not, text };
  }

  /** `(f = 1 || f = 2)` and `(f != 1 && f != 2)`: one of several, and none of them. */
  #several(tokens: Tokens): Compared | null {
    if (tokens[0]?.kind !== 'lparen' || tokens.at(-1)?.kind !== 'rparen') return null;
    const inside = tokens.slice(1, -1);
    for (const [by, op] of [
      ['||', '='],
      ['&&', '!='],
    ] as const) {
      const parts = this.#split(inside, by) ?? [];
      if (parts.length < 2) continue;
      let field: Field | null = null;
      let variable = false;
      const values: (Value | null)[] = [];
      for (const p of parts) {
        const c = this.#comparison(p);
        if (c?.condition.kind !== 'is') return null;
        const { condition } = c;
        // Only the plain form: `=~` may be a list of its own.
        if (!p.some((t) => t.kind === 'op' && this.#word(t) === op)) return null;
        if (field !== null && !sameField(field, condition.field)) return null;
        field = condition.field;
        variable ||= c.variable;
        values.push(...condition.values);
      }
      if (field === null) return null;
      return { condition: { kind: 'is', field, not: by === '&&', values }, variable };
    }
    return null;
  }

  /** The conditions between the braces; null when they are no such thing. */
  #items(tokens: Tokens): Item[] | null {
    const place = (of: Tokens): Span => ({ from: of[0]?.from ?? 0, to: of.at(-1)?.to ?? 0 });
    if (tokens.length === 0) return [];
    const either = this.#split(tokens, '||');
    if (either === null) return null;
    if (either.length > 1) return [{ kind: 'hand', either: true, ...place(tokens) }];
    const out: Item[] = [];
    for (const part of this.#split(tokens, '&&') ?? [[]]) {
      if (part.length === 0) return null;
      const c = this.#comparison(part) ?? this.#several(part);
      const at = place(part);
      const before = out.at(-1);
      const both =
        c === null || before?.kind !== 'condition' ? null : between(before.condition, c.condition);
      if (both !== null && before !== undefined) {
        out[out.length - 1] = {
          kind: 'condition',
          condition: both,
          variable: false,
          from: before.from,
          to: at.to,
        };
      } else {
        out.push(
          c === null ? { kind: 'hand', either: false, ...at } : { kind: 'condition', ...c, ...at },
        );
      }
    }
    return out;
  }

  /** `a, b)` from token `i`, up to the end of the bracket. */
  #fields(tokens: Tokens, i: number): { readonly fields: Field[]; readonly next: number } | null {
    const fields: Field[] = [];
    for (let k = i; ; k++) {
      const at = fieldAt(this.#text, tokens, k);
      if (at === null) return null;
      fields.push(at.field);
      k = at.next;
      const end = tokens[k]?.kind;
      if (end === 'rparen') return { fields, next: k + 1 };
      if (end !== 'comma') return null;
    }
  }

  /** `| measure [by (…)] [| topk(n)]`, all of the tokens; null for any other. */
  #count(tokens: Tokens): Count | null {
    let i = 0;
    const take = (word: string): boolean => {
      if (this.#word(tokens[i]) !== word) return false;
      i++;
      return true;
    };
    if (!take('|')) return null;
    const fn = this.#word(tokens[i++]);
    if (!take('(')) return null;
    let measure: Measure;
    if (fn === 'rate' || fn === 'count_over_time') {
      measure = { of: fn === 'rate' ? 'rate' : 'count' };
    } else {
      const of = Object.hasOwn(NUMERIC, fn) ? NUMERIC[fn] : undefined;
      const at = fieldAt(this.#text, tokens, i);
      if (of === undefined || at === null || !takesSize(at.field)) return null;
      const { field } = at;
      i = at.next;
      const share: number[] = [];
      while (of === 'quantile' && take(',')) {
        const t = tokens[i++];
        const n = t?.kind === 'number' ? Number(this.#word(t)) : NaN;
        if (!(n <= 1)) return null;
        share.push(n);
      }
      if (of === 'quantile' && share.length === 0) return null;
      measure = of === 'quantile' ? { of, field, at: share } : { of, field };
    }
    if (!take(')')) return null;
    let by: readonly Field[] = [];
    if (take('by')) {
      const list = take('(') ? this.#fields(tokens, i) : null;
      if (list === null) return null;
      by = list.fields;
      i = list.next;
    }
    let keep: Count['keep'] = null;
    if (take('|')) {
      const which = take('topk') ? 'top' : take('bottomk') ? 'bottom' : null;
      if (which === null || !take('(')) return null;
      const n = this.#word(tokens[i++]);
      if (!/^[1-9]\d{0,5}$/.test(n) || !take(')')) return null;
      keep = { which, n: Number(n) };
    }
    return i === tokens.length ? { measure, by, keep } : null;
  }

  /** The text as one value; undefined when it is none. */
  value(): Value | null | undefined {
    const tokens = lexTraceQL(this.#text);
    return tokens.every((t) => t.closed) ? this.#value(tokens)?.value : undefined;
  }

  read(): Reading {
    const text = this.#text;
    const all = lexTraceQL(text);
    const tokens = all.filter((t) => t.kind !== 'space');
    if (tokens.length === 0) return { text, kind: 'empty', steps: [], tail: null };
    const hand: Reading = { text, kind: 'hand', steps: [], tail: null };
    // What the language may not have at all, or what may be a comment, could hide where a part ends.
    if (tokens.some((t) => t.kind === 'error' || !t.closed)) return hand;
    const code = all.map((t) => (t.kind === 'string' ? '"' : this.#word(t))).join('');
    if (/\/[/*]/.test(code)) return hand;

    const steps: Step[] = [];
    let i = 0;
    do {
      const open = tokens[i];
      let end = i + 1;
      while (end < tokens.length && !isBrace(tokens[end])) end++;
      const close = tokens[end];
      if (open?.kind !== 'lbrace' || close?.kind !== 'rbrace') return hand;
      const items = this.#items(tokens.slice(i + 1, end));
      if (items === null) return hand;
      steps.push({ items, from: open.from, to: close.to });
      i = end + 1;
    } while (this.#word(tokens[i]) === '&&' && i++ > 0);

    const rest = tokens.slice(i);
    const [bar] = rest;
    const last = rest.at(-1);
    if (bar === undefined || last === undefined) return { text, kind: 'query', steps, tail: null };
    // With another `{ … }` in it, it may be about other steps than those before.
    if (this.#word(bar) !== '|' || rest.some(isBrace)) return hand;
    const place = { from: bar.from, to: last.to };
    const count = this.#count(rest);
    return {
      text,
      kind: 'query',
      steps,
      tail: count === null ? { kind: 'hand', ...place } : { kind: 'count', count, ...place },
    };
  }
}

/** `a > 1` and then `a < 5` as one; null when they are no such pair. */
function between(a: Condition, b: Condition): Range | null {
  if (a.kind !== 'range' || b.kind !== 'range' || !sameField(a.field, b.field)) return null;
  const { min } = a;
  const { max } = b;
  if (min === undefined || a.max !== undefined || max === undefined || b.min !== undefined)
    return null;
  // A time and a number aren't on one scale.
  if ((min.value.type === 'duration') !== (max.value.type === 'duration')) return null;
  return { kind: 'range', field: a.field, min, max };
}

export const readQuery = (text: string): Reading => new Reader(text).read();

/** A whole text as a value, such as a key of the address, null for `nil`; undefined when it is none. */
export const readValue = (text: string): Value | null | undefined => new Reader(text).value();
