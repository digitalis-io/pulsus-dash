/**
 * A reader for log queries (T09 §4.10): the selector and the stages of a LogQL text, each with its place, over the
 * tokens of `lexer.ts`. It reads a text that is being typed as well: what it can't read is a part "written by hand"
 * with a place like any other, up to where the next stage begins. It never throws, takes linear time, and says nothing
 * about whether the database takes the query (T09-002). Queries that count (`sum(…)`) are recognised here, and read by
 * `counting.ts`.
 */
import { FUNCTIONS, STAGES } from './grammar';
import { lexLogQL, type Token } from './lexer';
import { ANY_CASE, listOf, matchesEmpty, unquote } from './literals';

/** A variable as the server reads it. An escaped `\x24name` is none. */
const VARIABLE = /\$[A-Za-z_{]/;

/** A stretch of a text: UTF-16 offsets, `to` excluded. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

export interface Value extends Span {
  /** `words`: what `word("a", "b")` of a line filter asks for. */
  readonly kind: 'string' | 'number' | 'ip' | 'words';
  /** Decoded; a number as written. */
  readonly text: string;
  /** The server puts something else in its place, or in the place of a piece of it. */
  readonly variable: boolean;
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
  /** It ends in a comment, so only a line break ends it. */
  readonly comment: boolean;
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
  /** The labels it takes away under some condition or none: of `drop` those named, of `label_format` those renamed. */
  readonly takes: readonly string[];
  /** Of `keep`: the labels it keeps whatever their value. */
  readonly keeps: readonly string[] | null;
  /** Of `drop` and `keep`: it looks at the value of a label. */
  readonly conditional: boolean;
  /** It ends in a bare label, and would take a following `!= "x"` as a condition of that. */
  readonly open: boolean;
}

/** Whether a stage may see a field that a parser before it found. */
export const readsFields = (s: Stage): boolean =>
  s.kind === 'filter' ||
  s.kind === 'hand' ||
  (s.kind === 'other' &&
    (s.name === 'keep' || s.name === 'drop' ? s.conditional : s.name !== 'decolorize'));

/** Stages after which the line is another one. */
const CHANGES_LINE = new Set(['line_format', 'unpack', 'decolorize']);
export const changesLine = (s: Stage): boolean => 'name' in s && CHANGES_LINE.has(s.name);

/** Whether a stage may take a label away. */
export const takesAway = (s: OtherStage, name: string): boolean =>
  s.keeps === null ? s.takes.includes(name) && !s.fields.includes(name) : !s.keeps.includes(name);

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

  /** `tokens` without spaces. */
  constructor(text: string, tokens: readonly Token[]) {
    this.#text = text;
    this.#tokens = tokens;
  }

  read(): LogQuery {
    const first = this.#tokens[0];
    const last = this.#tokens.at(-1);
    const text = this.#text;
    if (first === undefined || last === undefined) {
      return { text, kind: 'empty', selector: null, stages: [] };
    }
    if (first.kind !== 'lbrace') {
      const all: Hand = { kind: 'hand', comment: false, from: first.from, to: last.to };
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
          stage = { ...stage, from: before.from };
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
    const comment = this.#comment();
    if (comment) this.#skipLine();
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
    return { kind: 'hand', comment, from, to: this.#end() };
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
      const comment = this.#comment();
      if (comment) this.#skipLine();
      else {
        do this.#i++;
        while (
          this.#at() !== undefined &&
          !['comma', 'rbrace', 'pipe', 'lineFilter'].includes(this.#at()?.kind ?? '') &&
          !this.#comment()
        );
      }
      items.push({ kind: 'hand', comment, from: t.from, to: this.#end() });
    }
    return { from: open.from, to: this.#end(), closed: false, items };
  }

  #string(): Value | null {
    const t = this.#at();
    if ((t?.kind !== 'string' && t?.kind !== 'rawString') || !t.closed) return null;
    const text = unquote(this.#source(t));
    if (text === null) return null;
    this.#i++;
    return {
      kind: 'string',
      text,
      variable: VARIABLE.test(this.#source(t)),
      from: t.from,
      to: t.to,
    };
  }

  #ip(): Value | null {
    const from = this.#at()?.from ?? 0;
    if (this.#word().toLowerCase() !== 'ip' || !this.#is('lparen', 1)) return null;
    this.#i += 2;
    const v = this.#string();
    const close = this.#take('rparen');
    return v === null || close === null ? null : { ...v, kind: 'ip', from, to: close.to };
  }

  #words(): Value | null {
    const from = this.#at()?.from ?? 0;
    if (this.#word().toLowerCase() !== 'word' || !this.#is('lparen', 1)) return null;
    this.#i += 2;
    let variable = false;
    const words = this.#list(() => {
      const v = this.#string();
      variable ||= v?.variable === true;
      return v && v.text;
    });
    const close = this.#take('rparen');
    if (words === null || close === null) return null;
    return { kind: 'words', text: words.join(' '), variable, from, to: close.to };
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
        value = { kind: 'number', text: this.#source(t), variable: false, from: t.from, to: t.to };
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
      const v = this.#is('ident') ? (this.#ip() ?? this.#words()) : this.#string();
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
    const other = (more: Partial<OtherStage> = {}): OtherStage => ({
      fields: [],
      takes: [],
      keeps: null,
      conditional: false,
      open: false,
      ...more,
      kind: 'other',
      name,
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
        const takes: string[] = [];
        const names = this.#list(() => {
          const label = this.#take('ident');
          const op = this.#take('matchOp');
          if (label === null || op === null || this.#source(op) !== '=') return null;
          const old = this.#take('ident');
          if (old !== null) takes.push(this.#source(old));
          return (old ?? this.#string()) && this.#source(label);
        });
        return names && other({ fields: names, takes });
      }
      case 'drop':
      case 'keep': {
        const bare: string[] = [];
        const takes = this.#list(() => {
          const label = this.#take('ident');
          if (label === null) return null;
          if (!this.#take('matchOp')) bare.push(this.#source(label));
          else if (this.#string() === null) return null;
          return this.#source(label);
        });
        if (takes === null) return null;
        const more = { conditional: bare.length < takes.length, open: this.#is('ident', -1) };
        return other({ ...more, ...(name === 'keep' ? { keeps: bare } : { takes }) });
      }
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

/** The tokens of a text that say something. */
export const tokensOf = (text: string): Token[] => lexLogQL(text).filter((t) => t.kind !== 'space');

export const readQuery = (text: string): LogQuery => new Reader(text, tokensOf(text)).read();

/** The query for lines that these tokens of a longer text are; its places, and its `text`, are those of the whole. */
export const readWithin = (text: string, tokens: readonly Token[]): LogQuery =>
  new Reader(text, tokens).read();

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
  /** Null when it is about several fields: conditions on them joined by `or`, a unit only as a whole. */
  readonly name: string | null;
  readonly not: boolean;
  /** The values it asks for or leaves out, when it is a list of these; null for anything else. */
  readonly values: readonly string[] | null;
  /** The values stand for all their spellings in large and small letters. */
  readonly anyCase: boolean;
  /**
   * `values`: other values can take the place of its own. `sign`: only its opposite is certain. `none`: neither; a
   * comparison has no opposite, as lines without the field pass none, and what a variable stands for isn't known here.
   */
  readonly change: 'values' | 'sign' | 'none';
  /** Null for a group. */
  readonly condition: Condition | null;
}

function conditionUnit(c: Condition): Unit {
  const { op, value } = c;
  const unit = { node: c, name: c.name, not: op.startsWith('!'), anyCase: false, condition: c };
  // A number equals more texts than its own: 200 is 200.0.
  if (value.kind === 'number') {
    return { ...unit, values: /[<>]/.test(op) ? null : [value.text], change: 'none' };
  }
  if (value.variable) return { ...unit, values: null, change: 'none' };
  if (value.kind === 'ip') return { ...unit, values: null, change: 'sign' };
  if (!op.includes('~')) return { ...unit, values: [value.text], change: 'values' };
  const anyCase = value.text.startsWith(ANY_CASE);
  const values = listOf(anyCase ? value.text.slice(ANY_CASE.length) : value.text);
  return { ...unit, values, anyCase, change: values === null ? 'sign' : 'values' };
}

/** The one field that all of a filter is about, or null. */
function fieldOf(f: Filter): string | null {
  if (f.kind === 'condition') return f.name;
  const [first, ...rest] = f.items.map(fieldOf);
  return first !== undefined && rest.every((name) => name === first) ? first : null;
}

/** The parts of a filter that must all hold. */
export function unitsOf(f: Filter): Unit[] {
  if (f.kind === 'condition') return [conditionUnit(f)];
  if (f.join === 'and') return f.items.flatMap(unitsOf);
  const name = fieldOf(f);
  const values: string[] = [];
  for (const c of f.items) {
    if (name === null || c.kind !== 'condition' || c.op !== '=' || !isPlain(c.value)) {
      return [
        {
          node: f,
          name,
          not: false,
          values: null,
          anyCase: false,
          change: 'none',
          condition: null,
        },
      ];
    }
    values.push(c.value.text);
  }
  return [{ node: f, name, not: false, values, anyCase: false, change: 'values', condition: null }];
}

/** Whether a line filter asks for texts as they stand, so that others can take their place. */
export const isPlainLine = (s: LineFilter): boolean =>
  (s.op === '|=' || s.op === '!=') && s.values.every(isPlain);

const isPlain = (v: Value) => v.kind === 'string' && !v.variable;
