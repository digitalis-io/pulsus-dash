/**
 * A reader for log queries (T09 §4.10): the selector and the stages of a LogQL text, each with its place, over the
 * tokens of `lexer.ts`. It reads a text that is being typed as well: what it can't read is a part "written by hand"
 * with a place like any other, up to where the next stage begins. It never throws, takes linear time, and says nothing
 * about whether the database takes the query (T09-002). Queries that count (`sum(…)`) are recognised, not read.
 */
import { FUNCTIONS, STAGES } from './grammar';
import { lexLogQL, type Token } from './lexer';
import { listOf, matchesEmpty, unquote } from './literals';

/** A stretch of a text: UTF-16 offsets, `to` excluded. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

export interface Value extends Span {
  readonly kind: 'string' | 'number' | 'ip';
  /** Decoded; a number as written. */
  readonly text: string;
}

/** `name op value`: a matcher of the selector, or a condition of a label filter. */
export interface Condition extends Span {
  readonly kind: 'condition';
  readonly name: string;
  readonly op: string;
  readonly opAt: Span;
  readonly value: Value;
}

/** Conditions joined by one word. `paren`: it has brackets around it, and they belong to its place. */
export interface Group extends Span {
  readonly kind: 'group';
  readonly join: 'and' | 'or';
  readonly paren: boolean;
  readonly items: readonly Filter[];
}

export type Filter = Condition | Group;

export interface Hand extends Span {
  readonly kind: 'hand';
}

export interface Selector extends Span {
  readonly closed: boolean;
  readonly items: readonly (Condition | Hand)[];
}

export interface LineFilter extends Span {
  readonly kind: 'line';
  readonly op: string;
  readonly opAt: Span;
  /** More than one: joined by `or`. */
  readonly values: readonly Value[];
}

export interface FilterStage extends Span {
  readonly kind: 'filter';
  readonly filter: Filter;
}

export interface ParserStage extends Span {
  readonly kind: 'parser';
  readonly name: string;
  /** The fields it names itself; null when it takes all it finds. */
  readonly fields: readonly string[] | null;
}

/** A stage that is read but only ever kept as it is: `line_format`, `keep` and the like. */
export interface OtherStage extends Span {
  readonly kind: 'other';
  readonly name: string;
  /** The labels it sets. */
  readonly fields: readonly string[];
}

export type Stage = LineFilter | FilterStage | ParserStage | OtherStage | Hand;

export interface LogQuery {
  readonly text: string;
  /** `empty`: only spaces. `metric`: a query that counts. `hand`: no selector at its start. */
  readonly kind: 'lines' | 'empty' | 'metric' | 'hand';
  /** Null unless `lines`. */
  readonly selector: Selector | null;
  /** In the order of the text. What is between the parts is only spaces. A text of another kind is one `Hand`. */
  readonly stages: readonly Stage[];
}

const FUNCTION = new Set(FUNCTIONS);
const STAGE = new Set(STAGES);
const MAX_BRACKETS = 50;

/** Names that a label filter takes only in brackets, since a stage begins with the same word. */
export const isStageWord = (name: string): boolean =>
  STAGE.has(name.toLowerCase()) || name.toLowerCase() === 'ip';

const GROUP_NAME = /\(\?P?<([A-Za-z0-9_]+)>/g;
const PATTERN_NAME = /<([A-Za-z_][A-Za-z0-9_]*)>/g;
const namesIn = (s: string, re: RegExp): string[] => Array.from(s.matchAll(re), (m) => m[1] ?? '');

class Reader {
  readonly #text: string;
  readonly #tokens: readonly Token[];
  #i = 0;

  constructor(text: string) {
    this.#text = text;
    this.#tokens = lexLogQL(text).filter((t) => t.kind !== 'space');
  }

  read(): LogQuery {
    const first = this.#tokens[0];
    const last = this.#tokens.at(-1);
    const text = this.#text;
    if (first === undefined || last === undefined) {
      return { text, kind: 'empty', selector: null, stages: [] };
    }
    if (first.kind !== 'lbrace') {
      const all: Hand = { kind: 'hand', from: first.from, to: last.to };
      return { text, kind: this.#counts() ? 'metric' : 'hand', selector: null, stages: [all] };
    }
    const selector = this.#selector(first);
    const stages: Stage[] = [];
    while (this.#i < this.#tokens.length) {
      const start = this.#i;
      let stage = this.#stage();
      if (stage === null || !this.#ends()) {
        this.#i = start;
        stage = this.#hand();
        const before = stages.at(-1);
        if (before?.kind === 'hand') {
          stages.pop();
          stage = { kind: 'hand', from: before.from, to: stage.to };
        }
      }
      stages.push(stage);
    }
    return { text, kind: 'lines', selector, stages };
  }

  #at(k = 0): Token | undefined {
    return this.#tokens[this.#i + k];
  }

  #is(kind: Token['kind'], k = 0): boolean {
    return this.#at(k)?.kind === kind;
  }

  #word(k = 0): string {
    const t = this.#at(k);
    return t?.kind === 'ident' ? this.#text.slice(t.from, t.to) : '';
  }

  #take(kind: Token['kind']): Token | null {
    const t = this.#at();
    if (t?.kind !== kind) return null;
    this.#i++;
    return t;
  }

  #source(t: Span): string {
    return this.#text.slice(t.from, t.to);
  }

  /** The end of the last token taken. */
  #end(): number {
    return this.#tokens[this.#i - 1]?.to ?? 0;
  }

  /** A query that counts begins with a function, or with a number or a bracket before one. */
  #counts(): boolean {
    let k = 0;
    while (['lparen', 'number', 'arith', 'cmpOp'].includes(this.#at(k)?.kind ?? '')) k++;
    return (
      FUNCTION.has(this.#word(k).toLowerCase()) &&
      (this.#is('lparen', k + 1) || ['by', 'without'].includes(this.#word(k + 1).toLowerCase()))
    );
  }

  #excludes(k = 0): boolean {
    const t = this.#at(k);
    return t?.kind === 'matchOp' && this.#text.charAt(t.from) === '!';
  }

  #comment(): boolean {
    const t = this.#at();
    return t?.kind === 'error' && this.#text.charAt(t.from) === '#';
  }

  /** Whether a stage may end before the next token. */
  #ends(): boolean {
    const t = this.#at();
    return (
      t === undefined ||
      t.kind === 'pipe' ||
      t.kind === 'lineFilter' ||
      t.kind === 'lbracket' ||
      this.#excludes() ||
      this.#comment()
    );
  }

  #skipLine(): void {
    const from = this.#at()?.from ?? this.#text.length;
    const end = this.#text.indexOf('\n', from);
    while ((this.#at()?.from ?? Infinity) < (end < 0 ? Infinity : end)) this.#i++;
  }

  /** One part from here to the next stage, or for a `#` to the end of its line. */
  #hand(): Hand {
    const from = this.#at()?.from ?? 0;
    if (this.#comment()) this.#skipLine();
    else {
      do this.#i++;
      while (
        this.#at() !== undefined &&
        !this.#is('pipe') &&
        !this.#is('lineFilter') &&
        !(this.#excludes() && !this.#is('ident', -1)) &&
        !this.#comment()
      );
    }
    return { kind: 'hand', from, to: this.#end() };
  }

  #selector(open: Token): Selector {
    this.#i++;
    const items: (Condition | Hand)[] = [];
    for (;;) {
      const t = this.#at();
      if (t === undefined || t.kind === 'pipe' || t.kind === 'lineFilter') break;
      if (items.length > 0 && this.#excludes() && !this.#is('comma', -1)) break;
      if (t.kind === 'rbrace') {
        this.#i++;
        return { from: open.from, to: t.to, closed: true, items };
      }
      if (t.kind === 'comma') {
        this.#i++;
        continue;
      }
      const start = this.#i;
      const matcher = this.#condition();
      if (
        matcher?.value.kind === 'string' &&
        (this.#is('comma') || this.#is('rbrace') || this.#ends())
      ) {
        items.push(matcher);
        continue;
      }
      this.#i = start;
      if (this.#comment()) this.#skipLine();
      else {
        do this.#i++;
        while (
          this.#at() !== undefined &&
          !['comma', 'rbrace', 'pipe', 'lineFilter'].includes(this.#at()?.kind ?? '') &&
          !this.#comment()
        );
      }
      items.push({ kind: 'hand', from: t.from, to: this.#end() });
    }
    return { from: open.from, to: this.#end(), closed: false, items };
  }

  #string(): Value | null {
    const t = this.#at();
    if ((t?.kind !== 'string' && t?.kind !== 'rawString') || !t.closed) return null;
    const text = unquote(this.#source(t));
    if (text === null) return null;
    this.#i++;
    return { kind: 'string', text, from: t.from, to: t.to };
  }

  #ip(): Value | null {
    const from = this.#at()?.from ?? 0;
    if (this.#word().toLowerCase() !== 'ip' || !this.#is('lparen', 1)) return null;
    this.#i += 2;
    const v = this.#string();
    const close = this.#take('rparen');
    return v === null || close === null ? null : { kind: 'ip', text: v.text, from, to: close.to };
  }

  #condition(): Condition | null {
    const name = this.#take('ident');
    const op = this.#at();
    if (name === null || (op?.kind !== 'matchOp' && op?.kind !== 'cmpOp')) return null;
    this.#i++;
    const sign = this.#source(op);
    let value = op.kind === 'matchOp' ? this.#string() : null;
    if (value === null && !sign.includes('~')) {
      const t = this.#at();
      if (op.kind === 'matchOp' && t?.kind === 'ident') value = this.#ip();
      else if (t?.kind === 'number' || t?.kind === 'duration' || t?.kind === 'bytes') {
        this.#i++;
        value = { kind: 'number', text: this.#source(t), from: t.from, to: t.to };
      }
    }
    if (value === null) return null;
    return {
      kind: 'condition',
      name: this.#source(name),
      op: sign,
      opAt: { from: op.from, to: op.to },
      value,
      from: name.from,
      to: value.to,
    };
  }

  #joined(join: 'and' | 'or', part: () => Filter | null): Filter | null {
    const items: Filter[] = [];
    do {
      const item = part();
      if (item === null) return null;
      items.push(item);
    } while (
      this.#word().toLowerCase() === join ? ++this.#i : join === 'and' && this.#take('comma')
    );
    const [first] = items;
    if (first === undefined || items.length === 1) return first ?? null;
    return { kind: 'group', join, paren: false, items, from: first.from, to: this.#end() };
  }

  #filter(depth: number): Filter | null {
    return this.#joined('or', () =>
      this.#joined('and', () => {
        const open = this.#take('lparen');
        if (open === null) return this.#condition();
        const inner = depth < MAX_BRACKETS ? this.#filter(depth + 1) : null;
        const close = this.#take('rparen');
        if (inner === null || close === null) return null;
        return {
          kind: 'group',
          join: 'and',
          paren: true,
          items: [inner],
          from: open.from,
          to: close.to,
        };
      }),
    );
  }

  /** `item, item…`; null when one can't be read. */
  #list(item: () => string | null): string[] | null {
    const out: string[] = [];
    do {
      const v = item();
      if (v === null) return null;
      out.push(v);
    } while (this.#take('comma'));
    return out;
  }

  /** The names of `a, b="path"` after a parser; null without any, undefined when they can't be read. */
  #parserFields(): readonly string[] | null | undefined {
    if (!this.#is('ident')) return null;
    const names = this.#list(() => {
      const name = this.#take('ident');
      if (name === null) return null;
      const op = this.#excludes() ? null : this.#take('matchOp');
      return op !== null && this.#string() === null ? null : this.#source(name);
    });
    return names ?? undefined;
  }

  #flags(): void {
    while (this.#is('arith') && this.#is('arith', 1) && this.#is('ident', 2)) {
      this.#i += 3;
      while (this.#is('arith') && this.#is('ident', 1)) this.#i += 2;
    }
  }

  #lineFilter(op: Token): LineFilter | null {
    this.#i++;
    const values: Value[] = [];
    do {
      const v = this.#is('ident') ? this.#ip() : this.#string();
      if (v === null) return null;
      values.push(v);
    } while (this.#word().toLowerCase() === 'or' && ++this.#i);
    return {
      kind: 'line',
      op: this.#source(op),
      opAt: { from: op.from, to: op.to },
      values,
      from: op.from,
      to: this.#end(),
    };
  }

  #stage(): Stage | null {
    const t = this.#at();
    if (t === undefined) return null;
    if (t.kind === 'lineFilter' || this.#excludes()) return this.#lineFilter(t);
    if (t.kind !== 'pipe') return null;
    this.#i++;
    const name = this.#word().toLowerCase();
    if (!isStageWord(name)) {
      const filter = this.#filter(0);
      return filter && { kind: 'filter', filter, from: t.from, to: this.#end() };
    }
    this.#i++;
    const parser = (fields: readonly string[] | null): ParserStage => ({
      kind: 'parser',
      name,
      fields,
      from: t.from,
      to: this.#end(),
    });
    const other = (fields: readonly string[] = []): OtherStage => ({
      kind: 'other',
      name,
      fields,
      from: t.from,
      to: this.#end(),
    });
    switch (name) {
      case 'logfmt':
      case 'json': {
        if (name === 'logfmt') this.#flags();
        const fields = this.#parserFields();
        return fields === undefined ? null : parser(fields);
      }
      case 'pattern':
      case 'regexp': {
        const v = this.#string();
        return v && parser(namesIn(v.text, name === 'regexp' ? GROUP_NAME : PATTERN_NAME));
      }
      case 'unpack':
        return parser(null);
      case 'decolorize':
        return other();
      case 'line_format':
        return this.#string() && other();
      case 'label_format': {
        const names = this.#list(() => {
          const label = this.#take('ident');
          const op = this.#take('matchOp');
          if (label === null || op === null || this.#source(op) !== '=') return null;
          return (this.#take('ident') ?? this.#string()) && this.#source(label);
        });
        return names && other(names);
      }
      case 'drop':
      case 'keep':
        return (
          this.#list(() => {
            const label = this.#take('ident');
            if (label === null || (this.#take('matchOp') && this.#string() === null)) return null;
            return '';
          }) && other()
        );
      case 'unwrap': {
        if (this.#take('ident') === null) return null;
        if (!this.#take('lparen')) return other();
        return this.#take('ident') && this.#take('rparen') && other();
      }
      default:
        return null;
    }
  }
}

export const readQuery = (text: string): LogQuery => new Reader(text).read();

/**
 * Whether the database takes the selector: it needs a matcher that a stream without the label doesn't pass. A selector
 * with a part written by hand passes, since nobody can tell.
 */
export function selects(s: Selector | null): boolean {
  if (s === null) return false;
  return s.items.some((m) => {
    if (m.kind === 'hand') return true;
    const list = m.op.includes('~') ? listOf(m.value.text) : [m.value.text];
    const empty = list === null ? matchesEmpty(m.value.text) : list.includes('');
    return m.op.startsWith('!') ? empty : !empty;
  });
}

/** What can be clicked in a label filter or selector: a condition, or `a="1" or a="2"` as one. */
export interface Unit {
  /** Its place, and what to remove when it goes. */
  readonly node: Filter;
  /** Null when conditions on several fields are joined by `or`, or the like: a unit only as a whole. */
  readonly name: string | null;
  readonly not: boolean;
  /** The values it asks for, when that is all it does. */
  readonly values: readonly string[] | null;
  /** Null for a group. */
  readonly condition: Condition | null;
}

function conditionUnit(c: Condition): Unit {
  const { op, value } = c;
  let values: readonly string[] | null = null;
  if (value.kind !== 'ip' && !/[<>]/.test(op)) {
    values = op.includes('~') ? listOf(value.text) : [value.text];
  }
  return { node: c, name: c.name, not: op.startsWith('!'), values, condition: c };
}

/** The parts of a filter that must all hold. */
export function unitsOf(f: Filter): Unit[] {
  if (f.kind === 'condition') return [conditionUnit(f)];
  if (f.join === 'and') return f.items.flatMap(unitsOf);
  const name = f.items[0]?.kind === 'condition' ? f.items[0].name : null;
  const values: string[] = [];
  for (const c of f.items) {
    if (c.kind !== 'condition' || c.name !== name || c.op !== '=' || c.value.kind !== 'string') {
      return [{ node: f, name: null, not: false, values: null, condition: null }];
    }
    values.push(c.value.text);
  }
  return [{ node: f, name, not: false, values, condition: null }];
}
