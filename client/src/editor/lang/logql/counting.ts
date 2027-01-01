/**
 * A reader for log queries that count (T09-027): one function over one list of lines, with one aggregation and a top round it.
 * The lines in it are read by `read.ts`, with their places in the whole text, so every edit of them works there too. What
 * stands round the lines in any other form is written by hand; the lines in it are read all the same. It never throws, and
 * takes linear time.
 */
import type { Token } from './lexer';
import { numberKind } from './literals';
import { readWithin, readQuery, tokensOf } from './read';
import type { Condition, Filter, FilterStage, LogQuery, Span, Stage } from './read';

/** How the number is written in the field: plain, or as a duration or a size. */
export type NumberAs = 'number' | 'duration' | 'bytes';

/** What is counted of the lines, or of a number that each of them has. */
export type Measure =
  | { readonly of: 'lines' | 'rate' }
  | {
      readonly of: 'avg' | 'min' | 'max' | 'sum';
      readonly field: string;
      readonly as: NumberAs;
    }
  /** `at`: 0.95 for what 95 of 100 stay under. */
  | {
      readonly of: 'quantile';
      readonly at: number;
      readonly field: string;
      readonly as: NumberAs;
    };

export interface Top {
  readonly which: 'top' | 'bottom';
  readonly n: number;
}

/** `by (a, b)`. */
export interface Grouping extends Span {
  readonly how: 'by' | 'without';
  readonly names: readonly string[];
  /** The places of the names. */
  readonly items: readonly Span[];
}

/** A function or an aggregation with its brackets, its grouping aside. */
export interface Call extends Span {
  /** In small letters. */
  readonly fn: string;
  readonly nameAt: Span;
  /** Its opening round bracket. */
  readonly open: number;
  /** The number before the lines. */
  readonly param: Span | null;
  readonly group: Grouping | null;
}

/** The stages before the function that deal with lines that can't be read, and with labels that nobody asked for. */
export interface Guard extends Span {
  /** `| drop __error__, …`. */
  readonly drop: Span | null;
  /** `| keep …`, with the names it keeps. */
  readonly keep: (Span & { readonly names: readonly string[] }) | null;
}

/** One list of lines in a query, and the function that is directly round it. */
export interface Part {
  /** The lines, without what is below. Its places are those of the whole text. */
  readonly lines: LogQuery;
  readonly guard: Guard | null;
  /** `| unwrap f`. */
  readonly number:
    | (Span & {
        readonly field: string;
        /** Null for any other conversion. */ readonly as: NumberAs | null;
      })
    | null;
  /** `| __error__=""` right after it. */
  readonly clean: Span | null;
  /** Further conditions after the number: written by hand. */
  readonly after: readonly Stage[];
  /** `[5m]`, with its brackets. `text`: without. */
  readonly range: (Span & { readonly text: string }) | null;
  /** Null when what is round the lines has another form. */
  readonly call: Call | null;
  /** The aggregation round the function. */
  readonly across: Call | null;
}

export interface CountReading {
  readonly text: string;
  /**
   * `lines`: a query for lines, or the beginning of one. `count`: all of it is read. `around`: what is round the one list of
   * lines is written by hand. `several`: more lists of lines than one. `hand`: it can't be read.
   */
  readonly kind: 'empty' | 'lines' | 'count' | 'around' | 'several' | 'hand';
  /** The lists of lines; of `hand` none. */
  readonly parts: readonly Part[];
  readonly top: (Top & { readonly call: Call }) | null;
  /** All but the spaces around it; of `hand` the place where reading ends. */
  readonly at: Span;
}

export const ERROR = '__error__';
const ERRORS = new Set([ERROR, '__error_details__']);
/** A name that no line has (the server's own, `logs/fields.go`), so that all lines count as one series. */
export const NO_FIELD = 'pulsus_dash_field';

/** The functions of a list of lines. */
const OVER_TIME = new Set(
  (
    'count_over_time rate rate_counter bytes_over_time bytes_rate avg_over_time sum_over_time min_over_time max_over_time ' +
    'stdvar_over_time stddev_over_time quantile_over_time first_over_time last_over_time absent_over_time'
  ).split(' '),
);
/** Whose curves, added up, give what the function gives for all their lines together. */
const ADDS = new Set(['count_over_time', 'rate', 'bytes_over_time', 'bytes_rate', 'sum_over_time']);
const ACROSS = new Set(['sum', 'avg', 'min', 'max', 'count']);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VARIABLE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;

/** `{name}` or `{name:format}` of a variable. */
const CURLY = /^\{[A-Za-z_]\w*(?::\w+)?\}/;

/** What a function may look back over: a duration, or a variable for one. */
export const isRange = (s: string): boolean => numberKind(s) === 'duration' || VARIABLE.test(s);

/** A token; a variable such as `${a}` is one, from `first` to `last` of the text's own. */
interface Word extends Span {
  readonly kind: Token['kind'] | 'variable';
  readonly first: number;
  readonly last: number;
}

function wordsOf(text: string, tokens: readonly Token[]): Word[] {
  const out: Word[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === undefined) break;
    const a = tokens[i + 1];
    let last = i;
    if (t.kind === 'error' && text.charAt(t.from) === '$' && a?.from === t.to) {
      if (a.kind === 'ident') last = i + 1;
      else if (a.kind === 'lbrace') {
        const [name] = CURLY.exec(text.slice(a.from, a.from + 200)) ?? [];
        // As many tokens as the brackets hold.
        if (name !== undefined) {
          last = i + 1;
          while ((tokens[last]?.to ?? Infinity) < a.from + name.length) last++;
        }
      }
    }
    const to = tokens[last]?.to ?? t.to;
    out.push({ kind: last > i ? 'variable' : t.kind, from: t.from, to, first: i, last });
    i = last;
  }
  return out;
}

const CLOSES = { rparen: 'lparen', rbracket: 'lbracket', rbrace: 'lbrace' } as const;

/** For each bracket its partner; or the place that makes the text unreadable. */
function pairs(
  text: string,
  tokens: readonly Token[],
  words: readonly Word[],
): Word | (number | undefined)[] {
  const partner = words.map((): number | undefined => undefined);
  const open: number[] = [];
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    if (w === undefined) break;
    const closed = tokens[w.first]?.closed !== false;
    // The language has no comments.
    if (!closed || (w.kind === 'error' && text.charAt(w.from) === '#')) return w;
    if (w.kind === 'lparen' || w.kind === 'lbracket' || w.kind === 'lbrace') open.push(k);
    else if (w.kind === 'rparen' || w.kind === 'rbracket' || w.kind === 'rbrace') {
      const o = open.pop();
      if (o === undefined || words[o]?.kind !== CLOSES[w.kind]) return w;
      partner[o] = k;
      partner[k] = o;
    }
  }
  const left = words[open.at(-1) ?? -1];
  return left ?? partner;
}

class Counting {
  readonly #text: string;
  readonly #tokens: readonly Token[];
  readonly #words: readonly Word[];
  readonly #partner: readonly (number | undefined)[];
  readonly #own: number | null;

  constructor(
    text: string,
    tokens: readonly Token[],
    words: readonly Word[],
    partner: readonly (number | undefined)[],
    own: number | null,
  ) {
    this.#own = own;
    this.#text = text;
    this.#tokens = tokens;
    this.#words = words;
    this.#partner = partner;
  }

  #is(k: number, kind: Word['kind']): boolean {
    return this.#words[k]?.kind === kind;
  }

  #source(k: number): string {
    const w = this.#words[k];
    return w === undefined ? '' : this.#text.slice(w.from, w.to);
  }

  #word(k: number): string {
    return this.#is(k, 'ident') ? this.#source(k).toLowerCase() : '';
  }

  #span(a: number, b: number): Span {
    return { from: this.#words[a]?.from ?? 0, to: this.#words[b]?.to ?? 0 };
  }

  /** `by (a, b)` whose first word is `k`, and its last word. */
  #grouping(k: number): { group: Grouping; last: number } | null {
    const how = this.#word(k);
    if ((how !== 'by' && how !== 'without') || !this.#is(k + 1, 'lparen')) return null;
    const last = this.#partner[k + 1] ?? k;
    const names: string[] = [];
    const items: Span[] = [];
    for (let i = k + 2; i < last; i++) {
      const isName = (i - k) % 2 === 0;
      if (!this.#is(i, isName ? 'ident' : 'comma')) return null;
      if (!isName) continue;
      names.push(this.#source(i));
      items.push(this.#span(i, i));
    }
    // Not with a comma at the end.
    if (names.length > 0 && (last - k) % 2 === 0) return null;
    return { group: { how, names, items, ...this.#span(k, last) }, last };
  }

  /** The call whose brackets open at the word `open`: with a grouping before or after them. */
  #call(open: number, param: number | null): { call: Call; first: number; last: number } | null {
    const close = this.#partner[open];
    if (close === undefined) return null;
    let name = open - 1;
    let group: Grouping | null = null;
    let last = close;
    if (this.#is(name, 'rparen')) {
      const before = (this.#partner[name] ?? 0) - 1;
      group = this.#grouping(before)?.group ?? null;
      if (group === null) return null;
      name = before - 1;
    }
    const after = this.#grouping(close + 1);
    if (after !== null) {
      if (group !== null) return null;
      ({ group, last } = after);
    }
    if (!this.#is(name, 'ident')) return null;
    const call = {
      fn: this.#word(name),
      nameAt: this.#span(name, name),
      open: this.#words[open]?.from ?? 0,
      param: param === null ? null : this.#span(param, param),
      group,
      ...this.#span(name, close),
    };
    return { call, first: name, last };
  }

  /** The list of lines that begins at the word `a`, with what is round it; and where reading goes on. */
  #part(a: number): { part: Part; first: number; last: number; next: number } | Word {
    const words = this.#words;
    let end = (this.#partner[a] ?? a) + 1;
    for (; end < words.length && !this.#is(end, 'lbracket') && !this.#is(end, 'rparen'); end++) {
      if (this.#is(end, 'lparen')) end = this.#partner[end] ?? end;
      // Two lists of lines with nothing between them that could part them.
      else if (this.#is(end, 'lbrace')) return words[end] as Word;
    }
    const first = words[a]?.first ?? 0;
    const all = readWithin(this.#text, this.#tokens.slice(first, (words[end - 1]?.last ?? 0) + 1));
    const close = this.#is(end, 'lbracket') ? this.#partner[end] : undefined;
    const split = (group: Grouping | null = null) => splitLines(this.#text, all, group, this.#own);
    if (close === undefined) {
      const part = { ...split(), range: null, call: null, across: null };
      return { part, first: a, last: end - 1, next: end };
    }
    const bad = words[close + 1];
    // Stages after the range: the lines are in two pieces.
    if (bad !== undefined && ['pipe', 'lineFilter', 'matchOp'].includes(bad.kind)) return bad;
    const at = this.#span(end, close);
    const text = this.#text.slice(at.from + 1, at.to - 1).trim();
    const part = { ...split(), range: { ...at, text }, call: null, across: null };
    const alone = { part, first: a, last: close, next: close + 1 };
    if (!isRange(text) || !this.#is(close + 1, 'rparen')) return alone;
    let open = a - 1;
    let param: number | null = null;
    if (this.#is(open, 'comma') && this.#is(open - 1, 'number')) [param, open] = [a - 2, a - 3];
    if (this.#partner[open] !== close + 1) return alone;
    const call = this.#call(open, param);
    if (
      call === null ||
      !OVER_TIME.has(call.call.fn) ||
      (param !== null) !== (call.call.fn === 'quantile_over_time')
    ) {
      return alone;
    }
    const own = { ...part, ...split(call.call.group), call: call.call };
    const around = { ...alone, ...call, part: own };
    if (this.#partner[call.first - 1] !== call.last + 1) return around;
    const across = this.#call(call.first - 1, null);
    if (across === null || !ACROSS.has(across.call.fn)) return around;
    const group = across.call.group ?? call.call.group;
    return { ...around, ...across, part: { ...own, ...split(group), across: across.call } };
  }

  /** `topk(5, …)` round the words from `first` to `last`. */
  #top(first: number, last: number) {
    const open = first - 3;
    const n = Number(this.#source(first - 2));
    if (!this.#is(first - 1, 'comma') || !this.#is(first - 2, 'number') || !isTop(n)) return null;
    if (this.#partner[open] !== last + 1) return null;
    const top = this.#call(open, first - 2);
    if (top === null || top.call.group !== null) return null;
    if (top.call.fn !== 'topk' && top.call.fn !== 'bottomk') return null;
    const which = top.call.fn === 'topk' ? ('top' as const) : ('bottom' as const);
    return { ...top, which, n };
  }

  read(at: Span): CountReading {
    const text = this.#text;
    const hand = (w: Span): CountReading => ({
      text,
      kind: 'hand',
      parts: [],
      top: null,
      at: { from: w.from, to: w.to },
    });
    const parts: Part[] = [];
    let whole = false;
    let top: CountReading['top'] = null;
    for (let k = 0; k < this.#words.length; k++) {
      if (!this.#is(k, 'lbrace')) continue;
      const p = this.#part(k);
      if ('kind' in p) return hand(p);
      parts.push(p.part);
      let { first, last } = p;
      const t = this.#top(first, last);
      if (t !== null) ({ first, last } = t);
      const { call, across } = p.part;
      // Groups within groups have no place among the controls.
      const plain = call !== null && (across === null || call.group === null);
      if (first === 0 && last === this.#words.length - 1 && plain) {
        whole = true;
        top = t === null ? null : { which: t.which, n: t.n, call: t.call };
      }
      k = p.next - 1;
    }
    if (parts.length === 0) return hand(at);
    const kind = parts.length > 1 ? 'several' : whole ? 'count' : 'around';
    return { text, kind, parts, top, at };
  }
}

/** How many a top may have. */
export const isTop = (n: number): boolean => Number.isInteger(n) && n > 0 && n <= 1000;

const isErrorDrop = (s: Stage | undefined): boolean =>
  s?.kind === 'other' &&
  s.name === 'drop' &&
  !s.conditional &&
  s.takes.includes(ERROR) &&
  s.takes.every((name) => ERRORS.has(name));

/** `| __error__=""`. */
const isClean = (s: Stage | undefined): boolean =>
  s?.kind === 'filter' &&
  s.filter.kind === 'condition' &&
  s.filter.name === ERROR &&
  s.filter.op === '=' &&
  s.filter.value.kind === 'string' &&
  s.filter.value.text === '';

/** `| __error__!=""`. */
const isOnlyErrors = (s: FilterStage): boolean =>
  s.filter.kind === 'condition' &&
  s.filter.name === ERROR &&
  s.filter.op === '!=' &&
  s.filter.value.text === '';

const UNWRAP = /^\|\s*unwrap\s+([A-Za-z_]\w*)\s*(?:\(\s*([A-Za-z_]\w*)\s*\))?$/i;

/**
 * Takes the stages for the function, and for its group, off those of the lines: as many as `own` says, or those that have the
 * form.
 */
function splitLines(
  text: string,
  all: LogQuery,
  group: Grouping | null,
  own: number | null,
): Pick<Part, 'lines' | 'guard' | 'number' | 'clean' | 'after'> {
  const { stages } = all;
  const u = stages.findIndex((s) => s.kind === 'other' && s.name === 'unwrap');
  const unwrap = stages[u];
  let number: Part['number'] = null;
  let clean: Span | null = null;
  let after: readonly Stage[] = [];
  let end = stages.length;
  if (unwrap !== undefined) {
    const [, a = '', b] = UNWRAP.exec(text.slice(unwrap.from, unwrap.to)) ?? [];
    const conversion = b === undefined ? 'number' : a.toLowerCase();
    const as = conversion === 'duration_seconds' ? 'duration' : conversion;
    number = {
      from: unwrap.from,
      to: unwrap.to,
      field: b ?? a,
      as: as === 'number' || as === 'duration' || as === 'bytes' ? as : null,
    };
    end = u;
    after = stages.slice(u + 1);
    const [next] = after;
    if (next !== undefined && isClean(next)) {
      clean = { from: next.from, to: next.to };
      after = after.slice(1);
    }
  }
  let k = end;
  const last = stages[k - 1];
  let keep: Guard['keep'] = null;
  if (
    own !== 0 &&
    last?.kind === 'other' &&
    last.name === 'keep' &&
    last.keeps !== null &&
    !last.conditional
  ) {
    // Any other `keep` is a person's: it says what the lines have.
    const names = group?.how === 'by' ? group.names : [];
    const read = new Set([NO_FIELD, number?.field, ...names]);
    const kept = new Set(last.keeps);
    const serves = isErrorDrop(stages[k - 2]) || last.keeps.some((name) => name === number?.field);
    if (
      serves &&
      last.keeps.every((name) => read.has(name)) &&
      names.every((name) => kept.has(name))
    ) {
      keep = { from: last.from, to: last.to, names: last.keeps };
      k--;
    }
  }
  const before = stages[k - 1];
  let drop: Span | null = null;
  if (before !== undefined && isErrorDrop(before) && (own === null || end - k < own)) {
    drop = { from: before.from, to: before.to };
    k--;
  }
  const from = (drop ?? keep)?.from;
  const to = (keep ?? drop)?.to;
  const guard = from === undefined || to === undefined ? null : { from, to, drop, keep };
  return { lines: { ...all, stages: stages.slice(0, k) }, guard, number, clean, after };
}

/**
 * What a query counts, and of which lines. `own`: how many stages at the end of the lines are there for the count; null when
 * only their form tells.
 */
export function readCount(text: string, own: number | null = null): CountReading {
  const tokens = tokensOf(text);
  const at = { from: tokens[0]?.from ?? 0, to: tokens.at(-1)?.to ?? 0 };
  if (tokens.length === 0 || tokens[0]?.kind === 'lbrace') {
    const lines = readQuery(text);
    const part: Part = {
      lines,
      guard: null,
      number: null,
      clean: null,
      after: [],
      range: null,
      call: null,
      across: null,
    };
    return { text, kind: lines.kind === 'empty' ? 'empty' : 'lines', parts: [part], top: null, at };
  }
  const words = wordsOf(text, tokens);
  const partner = pairs(text, tokens, words);
  if (!Array.isArray(partner)) {
    const { from, to } = partner;
    return { text, kind: 'hand', parts: [], top: null, at: { from, to } };
  }
  return new Counting(text, tokens, words, partner, own).read(at);
}

const OF_LINES: Readonly<Record<string, 'lines' | 'rate'>> = {
  count_over_time: 'lines',
  rate: 'rate',
};
const OF_NUMBERS: Readonly<Record<string, 'avg' | 'min' | 'max' | 'sum'>> = {
  avg_over_time: 'avg',
  min_over_time: 'min',
  max_over_time: 'max',
  sum_over_time: 'sum',
};

/** Whether curves that labels part are added up again to the same: `sum` of what can be added. */
export const addsUp = (p: Part): boolean => p.across?.fn === 'sum' && ADDS.has(p.call?.fn ?? '');

/**
 * What is counted; null for lines alone, and for what no control sets: another function, whose name `call.fn` has, or one with
 * an aggregation round it that makes something else of it, such as the highest rate or a sum of averages (`across.fn`).
 */
export function measureOf(part: Part, text: string): Measure | null {
  const { call, number, across } = part;
  if (call === null || (across !== null && !addsUp(part))) return null;
  if (number === null) {
    const of = OF_LINES[call.fn];
    return of === undefined ? null : { of };
  }
  const { field, as } = number;
  if (as === null) return null;
  const of = OF_NUMBERS[call.fn];
  if (of !== undefined) return { of, field, as };
  if (call.fn !== 'quantile_over_time' || call.param === null) return null;
  const at = Number(text.slice(call.param.from, call.param.to));
  return at >= 0 && at <= 1 ? { of: 'quantile', at, field, as } : null;
}

/** The labels that there is one curve for each of; null for no such choice. */
export const groupOf = ({ call, across }: Part): Grouping | null =>
  across === null ? (call?.group ?? null) : across.group;

const some = (f: Filter, test: (c: Condition) => boolean): boolean =>
  f.kind === 'group' ? f.items.some((i) => some(i, test)) : test(f);

export const looksAtErrors = (s: Stage): boolean =>
  s.kind === 'hand' || (s.kind === 'filter' && some(s.filter, (c) => ERRORS.has(c.name)));

const CANT_FAIL = new Set(['drop', 'keep', 'decolorize']);

/** What becomes of lines with an error after these stages. */
export interface Errors {
  /** Some stay with their error: a count is refused for them. */
  readonly stay: boolean;
  /** Some are left out. */
  readonly out: boolean;
  /** Some stay without their error. */
  readonly counted: boolean;
  /** The query looks at the errors in a way of its own, so that maybe none stay. */
  readonly unknown: boolean;
  /** How many of the stages can fail. */
  readonly risks: number;
}

export function errorsOf(stages: readonly Stage[]): Errors {
  let [stay, out, counted, unknown, risks] = [false, false, false, false, 0];
  for (const s of stages) {
    if (isErrorDrop(s)) [stay, counted] = [false, counted || stay];
    else if (isClean(s)) [stay, out] = [false, out || stay];
    else if (s.kind === 'filter' && looksAtErrors(s)) unknown ||= !isOnlyErrors(s);
    else if (
      s.kind === 'parser' ||
      s.kind === 'hand' ||
      (s.kind === 'other' && !CANT_FAIL.has(s.name)) ||
      (s.kind === 'filter' && some(s.filter, (c) => c.value.kind !== 'string'))
    ) {
      stay = true;
      risks++;
    }
  }
  return { stay, out, counted, unknown, risks };
}

/**
 * What the count does with lines that it can't read: it counts them too, it leaves out those without a number, or one of them
 * is enough for the source to refuse it. Null: there can't be any, or no one sentence holds for all of them.
 */
export function unreadOf(p: Part): 'counted' | 'left-out' | 'refused' | null {
  if (p.call === null) return null;
  if (p.number !== null) {
    if (p.clean !== null) return 'left-out';
    return p.after.some(looksAtErrors) ? null : 'refused';
  }
  const { stay, out, counted, unknown } = errorsOf(p.lines.stages);
  if (stay && !p.guard?.drop) return unknown ? null : 'refused';
  if (stay || counted) return out ? null : 'counted';
  return out ? 'left-out' : null;
}

export const isName = (s: string): boolean => NAME.test(s);
