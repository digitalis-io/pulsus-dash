/**
 * The table's filter expression (T22 §4.7.2): `<field> <cmp> <literal>` terms joined by `and`,
 * `or`, `not` and parentheses, read by this parser (no `eval`, no functions), at most 32 terms. A
 * field is a bare name (`job`, `Value`, `__name__`) or a back-quoted one (`` `Last #A` ``); a
 * literal is a number or a double-quoted string (`\"` and `\\` escapes). Text compares only with
 * `=` and `!=`; a term on an empty cell is false.
 */

export type Cmp = '>' | '>=' | '<' | '<=' | '=' | '!=';

export const MAX_TERMS = 32;

export type Literal =
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'text'; readonly value: string };

export type Expr =
  | { readonly op: 'term'; readonly field: string; readonly cmp: Cmp; readonly literal: Literal }
  | { readonly op: 'not'; readonly arg: Expr }
  | { readonly op: 'and' | 'or'; readonly left: Expr; readonly right: Expr };

export type ExprResult =
  | { readonly ok: true; readonly expr: Expr; readonly fields: readonly string[] }
  | { readonly ok: false; readonly message: string };

type Token =
  | { readonly t: 'field'; readonly v: string }
  | { readonly t: 'num'; readonly v: number }
  | { readonly t: 'str'; readonly v: string }
  | { readonly t: 'cmp'; readonly v: Cmp }
  | { readonly t: 'kw'; readonly v: 'and' | 'or' | 'not' }
  | { readonly t: '(' | ')' };

class ParseError extends Error {}

const NAME = /[A-Za-z_][A-Za-z0-9_.:]*/y;
const NUMBER = /-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const CMPS: readonly Cmp[] = ['>=', '<=', '!=', '>', '<', '='];

function quoted(s: string, i: number): { v: string; end: number } {
  let v = '';
  let j = i + 1;
  for (; j < s.length && s[j] !== '"'; j++) {
    if (s[j] === '\\') j += 1;
    v += s[j] ?? '';
  }
  if (j >= s.length) throw new ParseError('an unclosed "');
  return { v, end: j + 1 };
}

function lex(s: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i] ?? '';
    if (/\s/.test(c)) {
      i += 1;
    } else if (c === '(' || c === ')') {
      out.push({ t: c });
      i += 1;
    } else if (CMPS.some((x) => s.startsWith(x, i))) {
      const cmp = CMPS.find((x) => s.startsWith(x, i)) ?? '=';
      out.push({ t: 'cmp', v: cmp });
      i += cmp.length;
    } else if (c === '`') {
      const end = s.indexOf('`', i + 1);
      if (end < 0) throw new ParseError('an unclosed `');
      out.push({ t: 'field', v: s.slice(i + 1, end) });
      i = end + 1;
    } else if (c === '"') {
      const q = quoted(s, i);
      out.push({ t: 'str', v: q.v });
      i = q.end;
    } else {
      NUMBER.lastIndex = i;
      const num = /[\d.-]/.test(c) ? NUMBER.exec(s) : null;
      NAME.lastIndex = i;
      const name = num === null ? NAME.exec(s) : null;
      if (num !== null) {
        out.push({ t: 'num', v: Number(num[0]) });
        i += num[0].length;
      } else if (name !== null) {
        const w = name[0].toLowerCase();
        if (w === 'and' || w === 'or' || w === 'not') out.push({ t: 'kw', v: w });
        else out.push({ t: 'field', v: name[0] });
        i += name[0].length;
      } else throw new ParseError(`unexpected ${c}`);
    }
  }
  return out;
}

/**
 * Recursive descent: or := and ('or' and)*; and := unary ('and' unary)*;
 * unary := 'not' unary | '(' or ')' | term.
 */
class Parser {
  private at = 0;
  private terms = 0;
  readonly fields = new Set<string>();

  constructor(private readonly tokens: readonly Token[]) {}

  parse(): Expr {
    if (this.tokens.length === 0) throw new ParseError('an empty expression');
    const e = this.or();
    if (this.at < this.tokens.length) throw new ParseError('unexpected text after the expression');
    return e;
  }

  private kw(v: 'and' | 'or' | 'not'): boolean {
    const tk = this.tokens[this.at];
    if (tk?.t === 'kw' && tk.v === v) {
      this.at += 1;
      return true;
    }
    return false;
  }

  private or(): Expr {
    let left = this.and();
    while (this.kw('or')) left = { op: 'or', left, right: this.and() };
    return left;
  }

  private and(): Expr {
    let left = this.unary();
    while (this.kw('and')) left = { op: 'and', left, right: this.unary() };
    return left;
  }

  private unary(): Expr {
    if (this.kw('not')) return { op: 'not', arg: this.unary() };
    if (this.tokens[this.at]?.t === '(') {
      this.at += 1;
      const e = this.or();
      if (this.tokens[this.at]?.t !== ')') throw new ParseError('a missing )');
      this.at += 1;
      return e;
    }
    return this.term();
  }

  private term(): Expr {
    const f = this.tokens[this.at];
    const c = this.tokens[this.at + 1];
    const l = this.tokens[this.at + 2];
    if (f?.t !== 'field') throw new ParseError('a column name expected');
    if (c?.t === '(') throw new ParseError('functions are not supported');
    if (c?.t !== 'cmp') throw new ParseError(`a comparison expected after ${f.v}`);
    if (l?.t !== 'num' && l?.t !== 'str') throw new ParseError(`a value expected after ${c.v}`);
    if (l.t === 'str' && c.v !== '=' && c.v !== '!=')
      throw new ParseError('text compares only with = or !=');
    this.at += 3;
    this.terms += 1;
    if (this.terms > MAX_TERMS) throw new ParseError(`at most ${String(MAX_TERMS)} terms`);
    this.fields.add(f.v);
    const literal: Literal =
      l.t === 'num' ? { kind: 'number', value: l.v } : { kind: 'text', value: l.v };
    return { op: 'term', field: f.v, cmp: c.v, literal };
  }
}

/** The parsed expression and the fields it names, or why it is not one. */
export function parseExpr(text: string): ExprResult {
  try {
    const p = new Parser(lex(text));
    const expr = p.parse();
    return { ok: true, expr, fields: [...p.fields] };
  } catch (e) {
    if (e instanceof ParseError) return { ok: false, message: e.message };
    throw e;
  }
}

export function compare(a: number, cmp: Cmp, b: number): boolean {
  switch (cmp) {
    case '>':
      return a > b;
    case '>=':
      return a >= b;
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    case '=':
      return a === b;
    case '!=':
      return a !== b;
  }
}

/** How an expression reads a cell: its number (NaN if none) or its text ('' if none). */
export interface CellReader {
  num(field: string, row: number): number;
  text(field: string, row: number): string;
  isText(field: string): boolean;
}

/** Whether `row` matches `e`. A term on an empty cell is false, so `not` of it is true. */
export function evaluate(e: Expr, r: CellReader, row: number): boolean {
  switch (e.op) {
    case 'and':
      return evaluate(e.left, r, row) && evaluate(e.right, r, row);
    case 'or':
      return evaluate(e.left, r, row) || evaluate(e.right, r, row);
    case 'not':
      return !evaluate(e.arg, r, row);
    case 'term': {
      if (e.literal.kind === 'text') {
        const v = r.text(e.field, row);
        if (v === '') return false;
        return e.cmp === '=' ? v === e.literal.value : v !== e.literal.value;
      }
      const text = r.isText(e.field) ? r.text(e.field, row) : null;
      const v = text === null ? r.num(e.field, row) : text === '' ? NaN : Number(text);
      if (Number.isNaN(v)) return false;
      return compare(v, e.cmp, e.literal.value);
    }
  }
}
