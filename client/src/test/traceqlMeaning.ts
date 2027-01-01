/**
 * TraceQL as the made-up source reads it (`server/internal/pulsusfake/tracegen/query.go`), written a second time so that
 * tests of the client can ask which steps a text finds. `wire/fixtures/traceql/meaning.json` holds both to each other:
 * `TestMeaning` reads it on the server's side. What the source refuses is null.
 */
import { unquote } from '../editor/lang/strings';
import type { Bound, Condition } from '../traces/query/read';
import { durationNs, type Value } from '../traces/query/value';

/** As in the fixture: a value and its type. */
export interface Typed {
  readonly type: 'string' | 'int' | 'float' | 'bool';
  readonly value: string;
}
type Attrs = Readonly<Record<string, Typed>>;

export interface MadeStep {
  readonly id: string;
  readonly parent: string;
  readonly name: string;
  readonly message: string;
  /** As OTLP numbers them. */
  readonly kind: number;
  readonly status: number;
  /** In ns. */
  readonly start: number;
  readonly end: number;
  readonly resource: Attrs;
  readonly span: Attrs;
  readonly event: Attrs;
}

/** The first one began it. */
export interface MadeTrace {
  readonly id: string;
  readonly steps: readonly MadeStep[];
}

const s = (value: string): Typed => ({ type: 'string', value });
const n = (value: number): Typed => ({ type: 'int', value: String(value) });
const f = (value: string): Typed => ({ type: 'float', value });
const b = (value: boolean): Typed => ({ type: 'bool', value: String(value) });

const step = (
  id: number,
  parent: number,
  name: string,
  more: Partial<Omit<MadeStep, 'id' | 'parent' | 'name'>> = {},
): MadeStep => ({
  id: id.toString(16).padStart(16, '0'),
  parent: parent === 0 ? '' : parent.toString(16).padStart(16, '0'),
  name,
  message: '',
  kind: 1,
  status: 0,
  start: 0,
  end: 1_000_000,
  resource: {},
  span: {},
  event: {},
  ...more,
});

const NORTH = { region: s('north'), 'hall.no': n(7), 'a b': s('say "hi"') };
const SOUTH = { region: s('south'), 'hall.no': s('7'), 'a-b/c': b(true) };

/** Requests whose steps differ in all that the language can tell apart: 1, "1", 1.0 and true, a text with lines, none. */
export const TRACES: readonly MadeTrace[] = [
  {
    id: '0000000000000000000000000000a001',
    steps: [
      step(1, 0, 'GET /a.b', {
        kind: 2,
        status: 2,
        message: 'no\nluck',
        end: 2_840_000_000,
        resource: NORTH,
        span: { attempt: n(1), ratio: f('0.5') },
      }),
      step(2, 1, 'GET /aXb', {
        kind: 3,
        end: 604_000_000,
        resource: NORTH,
        span: { attempt: s('1'), note: s('two\nlines') },
      }),
      step(3, 1, 'read (all)', {
        kind: 3,
        status: 1,
        start: 5,
        end: 1_500_005,
        resource: SOUTH,
        span: { attempt: f('1.0'), ok: b(true) },
      }),
      step(4, 3, 'read', {
        kind: 5,
        status: 2,
        start: 5,
        end: 5,
        resource: SOUTH,
        span: { attempt: b(true), region: s('$HOME') },
        event: { why: s('C:\\temp') },
      }),
    ],
  },
  {
    id: '0000000000000000000000000000a002',
    steps: [
      step(5, 0, 'GET /a.b', {
        kind: 2,
        status: 1,
        end: 60_000_000_000,
        resource: SOUTH,
        span: { attempt: n(-3), ratio: f('-0.25') },
      }),
      step(6, 5, 'a|b', {
        kind: 4,
        end: 1_000,
        resource: { region: s('') },
        span: { attempt: n(2), note: s('a|b') },
      }),
      step(7, 5, 'b', { kind: 0, end: 90_061_500_000_000 }),
    ],
  },
  {
    id: '0000000000000000000000000000a003',
    steps: [
      step(8, 0, 'alone', {
        end: 604_000_000,
        resource: { 'a b': s('x'), region: s('north-2') },
        span: { ok: b(false), big: { type: 'int', value: '9007199254740993' } },
      }),
    ],
  },
];

/** What a step is asked for: a text, a number, a boolean, a word of the language, or nothing. */
type Seen =
  | { readonly is: 'text' | 'word'; readonly text: string }
  | { readonly is: 'number' | 'time'; readonly size: number }
  | { readonly is: 'bool'; readonly yes: boolean }
  | null;

interface Placed {
  readonly step: MadeStep;
  readonly trace: MadeTrace;
}
type Cond = (at: Placed) => boolean;

/** All steps, in order; `sets` counts in it. */
export const STEPS: readonly Placed[] = TRACES.flatMap((trace) =>
  trace.steps.map((x) => ({ step: x, trace })),
);

const KINDS = ['unspecified', 'internal', 'server', 'client', 'producer', 'consumer'];
const STATUSES = ['unset', 'ok', 'error'];

const INTRINSICS: Readonly<Record<string, string>> = {
  name: 'name',
  'span:name': 'name',
  kind: 'kind',
  'span:kind': 'kind',
  status: 'status',
  'span:status': 'status',
  statusMessage: 'statusMessage',
  'span:statusMessage': 'statusMessage',
  duration: 'duration',
  'span:duration': 'duration',
  'trace:duration': 'trace:duration',
  traceDuration: 'trace:duration',
  'trace:id': 'trace:id',
  'span:id': 'span:id',
  'span:parentID': 'span:parentID',
  rootName: 'rootName',
  'trace:rootName': 'rootName',
  nestedSetParent: 'nestedSetParent',
};

interface AskedField {
  readonly scope: string;
  readonly key: string;
}

const typed = (v: Typed | undefined): Seen => {
  if (v === undefined) return null;
  if (v.type === 'string') return { is: 'text', text: v.value };
  if (v.type === 'bool') return { is: 'bool', yes: v.value === 'true' };
  return { is: 'number', size: Number(v.value) };
};

function seen({ scope, key }: AskedField, { step: x, trace }: Placed): Seen {
  switch (scope) {
    case 'resource':
      return typed(x.resource[key]);
    case 'span':
      return typed(x.span[key]);
    case 'event':
      return typed(x.event[key]);
    // No made-up step has attributes of its instrumentation scope.
    case 'instrumentation':
    case 'scope':
      return null;
    case 'any':
      return typed(x.span[key] ?? x.resource[key]);
  }
  const text = (of: string): Seen => ({ is: 'text', text: of });
  switch (key) {
    case 'name':
      return text(x.name);
    case 'kind':
      return { is: 'word', text: KINDS[x.kind] ?? '' };
    case 'status':
      return { is: 'word', text: STATUSES[x.status] ?? '' };
    case 'statusMessage':
      return text(x.message);
    case 'duration':
      return { is: 'time', size: x.end - x.start };
    case 'trace:duration':
      return {
        is: 'time',
        size:
          Math.max(...trace.steps.map((y) => y.end)) - Math.min(...trace.steps.map((y) => y.start)),
      };
    case 'trace:id':
      return text(trace.id);
    case 'span:id':
      return text(x.id);
    case 'span:parentID':
      return text(x.parent);
    case 'rootName':
      return text(trace.steps[0]?.name ?? '');
    default:
      return { is: 'number', size: x === trace.steps[0] ? -1 : 1 };
  }
}

const DURATION = /^(?:(?:\d+(?:\.\d+)?|\.\d+)(?:ns|us|µs|ms|s|m|h))+$/;
const NS: Readonly<Record<string, number>> = {
  ns: 1,
  us: 1e3,
  µs: 1e3,
  ms: 1e6,
  s: 1e9,
  m: 6e10,
  h: 3.6e12,
};

const TOKEN =
  /^(?:"(?:[^"\\]|\\.)*"|`[^`]*`|\d*\.?\d+(?:ns|us|µs|ms|s|m|h)(?:\d+(?:ns|us|µs|ms|s|m|h))*|-?\d+(?:\.\d+)?|-?\.\d+|(?:resource|span|event|scope|link|instrumentation)?\.(?:"(?:[^"\\]|\\.)*"|[A-Za-z_][\w.\-/]*)|[A-Za-z_][\w:]*|&&|\|\||>>|=~|!~|!=|>=|<=|[{}()|=<>,~!])/;

/** What is made of the steps. */
export interface Counted {
  readonly fn: string;
  readonly of: string;
  readonly at: readonly number[];
  readonly by: readonly string[];
  /** Below 0: the lowest. */
  readonly keep: number;
}

export interface Meaning {
  /** For each `{ … }` the steps that meet it, by their places in `STEPS`. */
  readonly sets: readonly (readonly number[])[];
  /** Null: a search. */
  readonly counted: Counted | null;
  /** Of `select(…)`. */
  readonly select: readonly string[];
}

class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

const named = ({ scope, key }: AskedField): string =>
  scope === '' ? key : scope === 'any' ? `.${key}` : `${scope}.${key}`;

class Source {
  readonly #tokens: string[] = [];
  #i = 0;

  constructor(text: string) {
    for (let rest = text.trim(); rest !== ''; rest = rest.trim()) {
      const t = TOKEN.exec(rest)?.[0] ?? refuse('input');
      this.#tokens.push(t);
      rest = rest.slice(t.length);
    }
  }

  #next = (): string => this.#tokens[this.#i++] ?? refuse('the end');
  #take(t: string): boolean {
    if (this.#tokens[this.#i] !== t) return false;
    this.#i++;
    return true;
  }
  #want(t: string): void {
    if (!this.#take(t)) refuse(`no ${t}`);
  }

  read(): Meaning {
    const conds: Cond[] = [];
    do conds.push(this.#set());
    while (this.#take('&&'));
    const sets = conds.map((c) => STEPS.flatMap((x, i) => (c(x) ? [i] : [])));
    let counted = null as Counted | null;
    let select: string[] = [];
    while (this.#take('|')) {
      const fn = this.#next();
      this.#want('(');
      if (fn === 'select' && counted === null) select = this.#fields();
      else if ((fn === 'topk' || fn === 'bottomk') && counted?.keep === 0) {
        const k = this.#next();
        if (!/^[1-9]\d*$/.test(k)) refuse('k');
        this.#want(')');
        counted = { ...counted, keep: fn === 'topk' ? Number(k) : -Number(k) };
      } else if (counted === null) counted = this.#counted(fn);
      else refuse('one function');
    }
    if (this.#i < this.#tokens.length || (sets.length > 1 && counted !== null)) refuse('more');
    return { sets, counted, select };
  }

  #counted(fn: string): Counted {
    let of = '';
    const at: number[] = [];
    if (/^(?:sum|avg|min|max|histogram|quantile)_over_time$/.test(fn)) {
      of = named(this.#field());
      if (fn.startsWith('h') && of === 'trace:duration') refuse(of);
      while (fn.startsWith('q') && this.#take(',')) {
        const share = Number(this.#next());
        if (!(share >= 0 && share <= 1)) refuse('a quantile');
        at.push(share);
      }
      if (fn.startsWith('q') && at.length === 0) refuse('a quantile');
    } else if (fn !== 'rate' && fn !== 'count_over_time') refuse(fn);
    this.#want(')');
    let by: string[] = [];
    if (this.#take('by')) {
      this.#want('(');
      by = this.#fields();
    }
    return { fn, of, at, by, keep: 0 };
  }

  #fields(): string[] {
    const out: string[] = [];
    do out.push(named(this.#field()));
    while (this.#take(','));
    this.#want(')');
    return out;
  }

  #set(): Cond {
    this.#want('{');
    if (this.#take('}')) return () => true;
    const c = this.#or();
    this.#want('}');
    return c;
  }

  #or(): Cond {
    const all = [this.#and()];
    while (this.#take('||')) all.push(this.#and());
    return (x) => all.some((c) => c(x));
  }

  #and(): Cond {
    const all = [this.#one()];
    while (this.#take('&&')) all.push(this.#one());
    return (x) => all.every((c) => c(x));
  }

  #one(): Cond {
    if (this.#take('(')) {
      const c = this.#or();
      this.#want(')');
      return c;
    }
    if (this.#take('true')) return () => true;
    const field = this.#field();
    const op = this.#next();
    if (!['=', '!=', '=~', '!~', '>', '>=', '<', '<='].includes(op)) refuse(op);
    return compared(field, op, this.#value());
  }

  #field(): AskedField {
    const t = this.#next();
    const own = Object.hasOwn(INTRINSICS, t) ? INTRINSICS[t] : undefined;
    if (own !== undefined) return { scope: '', key: own };
    const dot = t.indexOf('.');
    const scope = t.slice(0, dot);
    if (dot < 0 || !['', 'resource', 'span', 'event', 'instrumentation'].includes(scope)) refuse(t);
    const key = t.slice(dot + 1);
    return {
      scope: scope === '' ? 'any' : scope,
      key: key.startsWith('"') ? (unquote(key) ?? key) : key,
    };
  }

  #value(): Seen {
    const t = this.#next();
    if (t.startsWith('"') || t.startsWith('`')) {
      const text = t.startsWith('`') ? t.slice(1, -1).replaceAll('\r', '') : unquote(t);
      return { is: 'text', text: text ?? refuse('an escape') };
    }
    if (t === 'true' || t === 'false') return { is: 'bool', yes: t === 'true' };
    if (t === 'nil') return null;
    if (KINDS.includes(t) || STATUSES.includes(t)) return { is: 'word', text: t };
    if (/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(t)) return { is: 'number', size: Number(t) };
    if (!DURATION.test(t)) refuse(t);
    let size = 0;
    for (const [, many, unit = ''] of t.matchAll(/([\d.]+)(ns|us|µs|ms|s|m|h)/g))
      size += Math.round(Number(many) * (NS[unit] ?? 0));
    return { is: 'time', size };
  }
}

/** Why the source refuses the comparison, or false. */
function amiss({ scope, key }: AskedField, op: string, v: Seen): boolean {
  const order = /[<>]/.test(op);
  if (v === null) return scope === '' || (op !== '=' && op !== '!=');
  if (scope === '' && (key === 'status' || key === 'kind'))
    return (
      v.is !== 'word' ||
      order ||
      op.includes('~') ||
      !(key === 'status' ? STATUSES : KINDS).includes(v.text)
    );
  if (op.includes('~') && v.is !== 'text') return true;
  if (scope !== '') return v.is === 'word' || v.is === 'time' || (order && v.is !== 'number');
  if (/duration$/i.test(key)) return v.is !== 'time';
  if (key === 'nestedSetParent') return v.is !== 'number';
  return v.is !== 'text' || order;
}

/** A pattern that the whole of a text meets. */
function wholly(pattern: string): RegExp {
  const [, all = '', rest = ''] = /^(\(\?s\))?([^]*)$/.exec(pattern) ?? [];
  return new RegExp(`^(?:${rest})$`, all === '' ? 'u' : 'su');
}

function compared(field: AskedField, op: string, v: Seen): Cond {
  if (amiss(field, op, v)) refuse(`${named(field)} ${op}`);
  if (v === null) return (x) => (seen(field, x) === null) === (op === '=');
  if (op.includes('~')) {
    const re = wholly('text' in v ? v.text : '');
    return (x) => {
      const own = seen(field, x);
      return own?.is === 'text' && re.test(own.text) === (op === '=~');
    };
  }
  return (x) => {
    const own = seen(field, x);
    if (own === null) return false;
    // One of another type is neither the same nor another one: `!= "x"` doesn't find a number.
    if ('size' in own && 'size' in v) {
      const [a, c] = [own.size, v.size];
      return (
        { '=': a === c, '!=': a !== c, '>': a > c, '>=': a >= c, '<': a < c, '<=': a <= c }[op] ??
        false
      );
    }
    if (own.is !== v.is) return false;
    const same = JSON.stringify(own) === JSON.stringify(v);
    return op === '=' ? same : op === '!=' && !same;
  };
}

/** What the source makes of a text; null when it refuses it. */
export function meaningOf(text: string): Meaning | null {
  try {
    return new Source(text).read();
  } catch (e) {
    if (e instanceof Refused || e instanceof SyntaxError) return null;
    throw e;
  }
}

const seenOf = (v: Value): Seen => {
  switch (v.type) {
    case 'string':
      return { is: 'text', text: v.value };
    case 'keyword':
      return { is: 'word', text: v.value };
    case 'bool':
      return { is: 'bool', yes: v.value === 'true' };
    case 'duration':
      return { is: 'time', size: Number(durationNs(v.value)) };
    default:
      return { is: 'number', size: Number(v.value) };
  }
};

/** Whether a step meets a condition as the controls mean it, without any text. */
export function holds(c: Condition, x: Placed): boolean {
  if (c.kind === 'first') return x.step === x.trace.steps[0];
  const field: AskedField =
    'intrinsic' in c.field ? { scope: '', key: c.field.intrinsic } : c.field;
  const own = seen(field, x);
  switch (c.kind) {
    case 'is': {
      const same = (v: Value | null): boolean => {
        const asked = v === null ? null : seenOf(v);
        if (own === null || asked === null) return own === asked;
        if ('size' in own && 'size' in asked) return own.size === asked.size;
        return JSON.stringify(own) === JSON.stringify(asked);
      };
      // Who hasn't got it is not said to have another one, nor who has one of another type.
      const alike = (v: Value | null): boolean => {
        const asked = v === null ? null : seenOf(v);
        return (
          asked === null ||
          own?.is === asked.is ||
          (own !== null && 'size' in own && 'size' in asked)
        );
      };
      return c.not
        ? own !== null && c.values.every((v) => alike(v) && !same(v))
        : c.values.some(same);
    }
    case 'contains':
      return own?.is === 'text' && own.text.includes(c.text) !== c.not;
    case 'matches':
      return own?.is === 'text' && wholly(c.pattern).test(own.text) !== c.not;
    case 'range': {
      if (own === null || !('size' in own)) return false;
      const { size } = own;
      const beyond = (b: Bound | undefined, sign: number): boolean => {
        if (b === undefined) return true;
        const of = seenOf(b.value);
        const by = of !== null && 'size' in of ? (size - of.size) * sign : NaN;
        return by > 0 || (b.closed && by === 0);
      };
      return beyond(c.min, 1) && beyond(c.max, -1);
    }
  }
}
